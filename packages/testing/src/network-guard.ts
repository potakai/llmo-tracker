import dgram from 'node:dgram'
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import net, { type LookupFunction } from 'node:net'

/**
 * テストから外へのネットワーク接続を止める。
 *
 * fetch（undici）・http / https・tls・Postgres のドライバーは、どれも最後は
 * net.Socket.prototype.connect でつなぐ。そこで止めれば、どのライブラリを通っても抜けられない。
 * 名前解決（DNS の問い合わせ自体が外に出る）と UDP も止める。fetch は行き先の URL を
 * エラーに出すため、手前でも確かめる。
 *
 * Node の組み込みモジュールはテストファイルをまたいで共有されるので、状態は globalThis に 1 つだけ持つ
 */

export type BlockedConnection = {
  /** 行き先。fetch は URL、それ以外は host:port か名前 */
  target: string
  via: 'fetch' | 'net' | 'dns' | 'udp'
}

type GuardState = {
  allowedHosts: ReadonlySet<string>
  blocked: readonly BlockedConnection[]
}

const STATE_KEY = Symbol.for('llmo.networkGuard')
const LOCAL_HOSTNAME = 'localhost'

type GlobalWithGuard = typeof globalThis & { [STATE_KEY]?: GuardState }

function state(): GuardState | undefined {
  return (globalThis as GlobalWithGuard)[STATE_KEY]
}

function setState(next: GuardState): void {
  ;(globalThis as GlobalWithGuard)[STATE_KEY] = next
}

/** 許可するホスト：localhost と、テスト用 DB（TEST_DATABASE_URL）の接続先 */
export function allowedHostsFromEnv(env: Record<string, string | undefined>): string[] {
  const databaseUrl = env.TEST_DATABASE_URL
  if (!databaseUrl) return [LOCAL_HOSTNAME]
  if (!URL.canParse(databaseUrl)) {
    throw new Error('TEST_DATABASE_URL が URL として読めません（ルートの .env を確認）')
  }
  const databaseHost = normalizeHost(new URL(databaseUrl).hostname)
  return [...new Set([LOCAL_HOSTNAME, databaseHost])]
}

/** 止めた接続を返して、記録を空にする */
export function takeBlockedConnections(): BlockedConnection[] {
  const current = state()
  if (!current) return []
  setState({ ...current, blocked: [] })
  return [...current.blocked]
}

/** テストを落とすときのメッセージ */
export function describeBlocked(blocked: readonly BlockedConnection[]): string {
  const lines = blocked.map(({ target, via }) => `  - ${target}（${via}）`)
  return [
    'テストから外部へのネットワーク接続をしようとしたので止めました。本物の API には繋がず、フェイクを使ってください：',
    ...lines,
  ].join('\n')
}

export class NetworkBlockedError extends Error {
  readonly code = 'ERR_NETWORK_BLOCKED_IN_TEST'

  constructor(readonly blocked: BlockedConnection) {
    super(`テストから外部へのネットワーク接続は禁止しています: ${blocked.target}`)
    this.name = 'NetworkBlockedError'
  }
}

function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
}

/** ループバック（127.0.0.0/8・::1・IPv4 射影の 127.x） */
export function isLoopbackAddress(address: string): boolean {
  const host = normalizeHost(address)
  if (net.isIPv4(host)) return host.startsWith('127.')
  if (!net.isIPv6(host)) return false
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true
  const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  return mapped?.[1]?.startsWith('127.') ?? false
}

function isAllowedHost(host: string): boolean {
  const normalized = normalizeHost(host)
  if (net.isIP(normalized) !== 0) return isLoopbackAddress(normalized)
  return state()?.allowedHosts.has(normalized) ?? false
}

function block(blocked: BlockedConnection): NetworkBlockedError {
  const current = state()
  if (current) setState({ ...current, blocked: [...current.blocked, blocked] })
  return new NetworkBlockedError(blocked)
}

/** すでに入れてあれば、許可するホストだけ差し替える */
export function installNetworkGuard(options: { allowedHosts: readonly string[] }): void {
  const allowedHosts = new Set(options.allowedHosts.map(normalizeHost))
  const current = state()
  if (current) {
    setState({ ...current, allowedHosts })
    return
  }
  setState({ allowedHosts, blocked: [] })
  guardSocketConnect()
  guardFetch()
  guardDns()
  guardUdp()
  // ESM の名前付き import（import { lookup } from 'node:dns/promises' など）にも差し替えを見せる
  syncBuiltinESMExports()
}

// ---- net（http / https / tls / fetch / Postgres はここを通る）----

type ConnectOptions = {
  host?: string
  port?: number | string
  path?: string
  lookup?: LookupFunction
}

function guardSocketConnect(): void {
  const originalConnect = net.Socket.prototype.connect
  const guarded = function (this: net.Socket, ...args: unknown[]) {
    const decision = decideConnect(args)
    if (decision.kind === 'block') {
      process.nextTick(() => this.destroy(decision.error))
      return this
    }
    const nextArgs = decision.kind === 'allow' ? args : decision.args
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, nextArgs)
  }
  net.Socket.prototype.connect = guarded as typeof net.Socket.prototype.connect
}

type ConnectDecision =
  | { kind: 'allow' }
  | { kind: 'block'; error: NetworkBlockedError }
  | { kind: 'rewrite'; args: unknown[] }

/**
 * connect の引数は (options, cb) / (port, host, cb) / (path, cb) のほか、
 * net.connect が内部で作る [options, cb] の配列（Node の内部の目印のシンボル付き）で来る
 */
function decideConnect(args: unknown[]): ConnectDecision {
  const [first, ...rest] = args
  if (Array.isArray(first)) {
    const inner = decideConnect(first)
    if (inner.kind !== 'rewrite') return inner
    return { kind: 'rewrite', args: [copyArrayWithSymbols(first, inner.args), ...rest] }
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { kind: 'allow' } // Unix ソケット
  if (typeof first === 'number' || typeof first === 'string') {
    // (port, host) の形は名前解決を差し替えられない
    const host = typeof rest[0] === 'string' ? rest[0] : LOCAL_HOSTNAME
    return isAllowedHost(host)
      ? { kind: 'allow' }
      : { kind: 'block', error: block({ target: `${host}:${first}`, via: 'net' }) }
  }
  if (first && typeof first === 'object') {
    const options = first as ConnectOptions
    if (options.path) return { kind: 'allow' } // Unix ソケット・名前付きパイプ（手元のプロセス間通信）
    const decision = decideHost(options)
    if (decision.kind !== 'rewrite') return decision
    return { kind: 'rewrite', args: [{ ...options, lookup: decision.lookup }, ...rest] }
  }
  return { kind: 'allow' }
}

function copyArrayWithSymbols(source: unknown[], items: unknown[]): unknown[] {
  const copy = [...items]
  for (const symbol of Object.getOwnPropertySymbols(source)) {
    Object.defineProperty(copy, symbol, { value: (source as never)[symbol], enumerable: false })
  }
  return copy
}

type HostDecision =
  | Exclude<ConnectDecision, { kind: 'rewrite' }>
  | { kind: 'rewrite'; lookup: LookupFunction }

function decideHost(options: ConnectOptions): HostDecision {
  const host = options.host ?? LOCAL_HOSTNAME
  const target = `${host}:${options.port ?? ''}`
  if (isAllowedHost(host)) return { kind: 'allow' }
  if (net.isIP(normalizeHost(host)) !== 0 || !options.lookup) {
    return { kind: 'block', error: block({ target, via: 'net' }) }
  }
  // 名前解決を差し替えている（サイト診断のテストが手元のサーバーに向けるやり方）。解決した先で確かめる
  return { kind: 'rewrite', lookup: guardResolvedAddresses(options.lookup, target) }
}

function guardResolvedAddresses(lookup: LookupFunction, target: string): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    lookup(hostname, lookupOptions, (error, address, family) => {
      if (error) {
        callback(error, address as string, family)
        return
      }
      const addresses = Array.isArray(address) ? address.map((a) => a.address) : [address]
      const outside = addresses.find((a) => !isLoopbackAddress(a))
      if (outside === undefined) {
        callback(null, address as string, family)
        return
      }
      callback(block({ target: `${target} → ${outside}`, via: 'net' }), '', 0)
    })
  }
}

// ---- fetch（行き先の URL をエラーに出す）----

function guardFetch(): void {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = urlOf(input)
    if (url && !isAllowedHost(url.hostname)) {
      return Promise.reject(block({ target: url.href, via: 'fetch' }))
    }
    return originalFetch(input, init)
  }
}

function urlOf(input: Parameters<typeof fetch>[0]): URL | undefined {
  const raw = input instanceof Request ? input.url : String(input)
  return URL.canParse(raw) ? new URL(raw) : undefined
}

// ---- 名前解決（問い合わせ自体が外に出る）----

const RESOLVER_METHODS = Object.getOwnPropertyNames(dns.Resolver.prototype).filter(
  (name) => name.startsWith('resolve') || name === 'reverse',
)

type AnyFunction = (...args: unknown[]) => unknown

function guardDns(): void {
  const callbackTargets: object[] = [dns, dns.Resolver.prototype]
  const promiseTargets: object[] = [dns.promises, dns.promises.Resolver.prototype]
  for (const target of callbackTargets) {
    for (const name of [...RESOLVER_METHODS, 'lookup', 'lookupService']) {
      wrapDnsMethod(target, name, 'callback')
    }
  }
  for (const target of promiseTargets) {
    for (const name of [...RESOLVER_METHODS, 'lookup', 'lookupService']) {
      wrapDnsMethod(target, name, 'promise')
    }
  }
}

function wrapDnsMethod(target: object, name: string, style: 'callback' | 'promise'): void {
  const original = (target as Record<string, unknown>)[name]
  if (typeof original !== 'function') return
  const guarded = function (this: unknown, ...args: unknown[]) {
    const host = String(args[0])
    // IP をそのまま渡した lookup は問い合わせをしない。つなぐときは net で確かめる
    const isAllowed =
      name === 'lookup' ? isAllowedHost(host) || net.isIP(host) !== 0 : isAllowedHost(host)
    if (isAllowed) return (original as AnyFunction).apply(this, args)
    const error = block({ target: host, via: 'dns' })
    if (style === 'promise') return Promise.reject(error)
    const callback = args.findLast((arg) => typeof arg === 'function') as AnyFunction | undefined
    if (callback) process.nextTick(callback, error)
    return undefined
  }
  Object.defineProperty(target, name, { value: guarded, writable: true, configurable: true })
}

// ---- UDP ----

function guardUdp(): void {
  const originalSend = dgram.Socket.prototype.send
  const originalConnect = dgram.Socket.prototype.connect
  // send(msg, [offset, length,] port, [address,] cb)。msg 以外で文字列になるのは address だけ
  const guardedSend = function (this: dgram.Socket, ...args: unknown[]) {
    const address = args.slice(1).find((arg) => typeof arg === 'string')
    const port = args.slice(1).findLast((arg) => typeof arg === 'number')
    assertUdpAllowed(address, port)
    return (originalSend as AnyFunction).apply(this, args)
  }
  const guardedConnect = function (this: dgram.Socket, ...args: unknown[]) {
    assertUdpAllowed(typeof args[1] === 'string' ? args[1] : undefined, args[0])
    return (originalConnect as AnyFunction).apply(this, args)
  }
  dgram.Socket.prototype.send = guardedSend as typeof dgram.Socket.prototype.send
  dgram.Socket.prototype.connect = guardedConnect as typeof dgram.Socket.prototype.connect
}

function assertUdpAllowed(address: string | undefined, port: unknown): void {
  // address を省くと localhost に送る
  if (address === undefined || isAllowedHost(address)) return
  throw block({ target: `${address}:${String(port ?? '')}`, via: 'udp' })
}
