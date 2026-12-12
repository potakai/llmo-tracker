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
 * 通すのは、ループバック（127.0.0.0/8・::1）と、テスト用 DB の接続先（ホストとポートの組）だけ。
 * 名前でつなぐときは、名前解決した結果がループバックかを確かめてからつなぐ。
 *
 * Node の組み込みモジュールはテストファイルをまたいで共有されるので、状態は globalThis に 1 つだけ持つ
 */

export type Endpoint = { host: string; port: number }

export type NetworkGuardConfig = {
  /** テスト用 DB の接続先。名前でも IP でもよい。このホストとポートの組だけは解決先を問わず通す */
  databaseEndpoint?: Endpoint
}

export type BlockedConnection = {
  /** 行き先。fetch は URL、それ以外は host:port か名前 */
  target: string
  via: 'fetch' | 'net' | 'dns' | 'udp'
}

type GuardState = {
  config: NetworkGuardConfig
  blocked: readonly BlockedConnection[]
}

const STATE_KEY = Symbol.for('llmo.networkGuard')
const LOCAL_HOSTNAME = 'localhost'
const POSTGRES_DEFAULT_PORT = 5432
const DEFAULT_PORTS: Record<string, number> = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 }

type GlobalWithGuard = typeof globalThis & { [STATE_KEY]?: GuardState }

function state(): GuardState | undefined {
  return (globalThis as GlobalWithGuard)[STATE_KEY]
}

function setState(next: GuardState): void {
  ;(globalThis as GlobalWithGuard)[STATE_KEY] = next
}

function currentConfig(): NetworkGuardConfig {
  return state()?.config ?? {}
}

/** 環境変数から作る。テスト用 DB は TEST_DATABASE_URL（ポートがなければ postgres.js と同じく PGPORT、なければ 5432） */
export function guardConfigFromEnv(env: Record<string, string | undefined>): NetworkGuardConfig {
  const databaseUrl = env.TEST_DATABASE_URL
  if (!databaseUrl) return {}
  if (!URL.canParse(databaseUrl)) {
    throw new Error('TEST_DATABASE_URL が URL として読めません（ルートの .env を確認）')
  }
  const url = new URL(databaseUrl)
  const port = Number(url.port || env.PGPORT || POSTGRES_DEFAULT_PORT)
  return { databaseEndpoint: { host: stripBrackets(url.hostname), port } }
}

/** 止めた接続を返して、記録を空にする */
export function takeBlockedConnections(): BlockedConnection[] {
  const current = state()
  if (!current) return []
  setState({ ...current, blocked: [] })
  return [...current.blocked]
}

/** 止めた接続が残っていれば、行き先を出してエラーにする（記録は空にする） */
export function assertNoBlockedConnections(): void {
  const blocked = takeBlockedConnections()
  if (blocked.length > 0) throw new Error(describeBlocked(blocked))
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

/** URL の IPv6 の [] を外す */
function stripBrackets(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1')
}

/** 名前を比べる形にする（大文字小文字と、末尾のドットを無視する）。IP には使わない */
function normalizeName(host: string): string {
  return host.toLowerCase().replace(/\.$/, '')
}

type IpFamily = 'ipv4' | 'ipv6'

/** Node が IP として扱う文字列か（'127.0.0.1.' のような末尾のドット付きは名前として解決される） */
function ipFamilyOf(host: string): IpFamily | undefined {
  const version = net.isIP(stripBrackets(host))
  if (version === 4) return 'ipv4'
  if (version === 6) return 'ipv6'
  return undefined
}

const LOOPBACK = new net.BlockList()
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK.addAddress('::1', 'ipv6')
LOOPBACK.addSubnet('::ffff:127.0.0.0', 104, 'ipv6')

/** ループバック（127.0.0.0/8・::1・IPv4 射影の 127.x）。IPv6 はどの書き方でも判定する */
export function isLoopbackAddress(address: string): boolean {
  const family = ipFamilyOf(address)
  return family !== undefined && LOOPBACK.check(stripBrackets(address), family)
}

/** 同じ接続先か。IP は書き方の違い（fd00::5 と fd00:0::5 など）を無視して比べる */
function isSameHost(a: string, b: string): boolean {
  const family = ipFamilyOf(a)
  if (family === undefined)
    return ipFamilyOf(b) === undefined && normalizeName(a) === normalizeName(b)
  if (ipFamilyOf(b) !== family) return false
  const list = new net.BlockList()
  list.addAddress(stripBrackets(a), family)
  return list.check(stripBrackets(b), family)
}

function isDatabaseEndpoint(endpoint: Endpoint, config: NetworkGuardConfig): boolean {
  const database = config.databaseEndpoint
  if (!database) return false
  return database.port === endpoint.port && isSameHost(database.host, endpoint.host)
}

/** 名前解決なしで通してよい行き先か（ループバックの IP か、テスト用 DB の接続先） */
export function isAllowedEndpoint(endpoint: Endpoint, config: NetworkGuardConfig): boolean {
  return isLoopbackAddress(endpoint.host) || isDatabaseEndpoint(endpoint, config)
}

function isLocalhostName(host: string): boolean {
  return ipFamilyOf(host) === undefined && normalizeName(host) === LOCAL_HOSTNAME
}

/** 名前でつないでよいか。解決した先は、つなぐ前にループバックかを確かめる */
function isAllowedName(host: string): boolean {
  const databaseHost = currentConfig().databaseEndpoint?.host
  if (ipFamilyOf(host) !== undefined) return false
  return isLocalhostName(host) || (databaseHost !== undefined && isSameHost(databaseHost, host))
}

function block(blocked: BlockedConnection): NetworkBlockedError {
  const current = state()
  if (current) setState({ ...current, blocked: [...current.blocked, blocked] })
  return new NetworkBlockedError(blocked)
}

/** すでに入れてあれば、設定だけ差し替える */
export function installNetworkGuard(config: NetworkGuardConfig): void {
  const current = state()
  if (current) {
    setState({ ...current, config })
    return
  }
  setState({ config, blocked: [] })
  guardSocketConnect()
  guardFetch()
  guardDns()
  guardUdp()
  // ESM の名前付き import（import { lookup } from 'node:dns/promises' など）にも差し替えを見せる
  syncBuiltinESMExports()
}

/** 名前解決を包み、解決した IP がすべて isAllowed（既定はループバック）のときだけ通す */
function guardResolvedAddresses(
  lookup: LookupFunction,
  describe: (hostname: string) => string,
  via: BlockedConnection['via'],
  isAllowed: (address: string) => boolean = isLoopbackAddress,
): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    lookup(hostname, lookupOptions, (error, address, family) => {
      if (error) {
        callback(error, address as string, family)
        return
      }
      const addresses = Array.isArray(address) ? address.map((a) => a.address) : [address]
      const outside = addresses.find((a) => !isAllowed(a))
      if (outside === undefined) {
        callback(null, address as string, family)
        return
      }
      callback(block({ target: `${describe(hostname)} → ${outside}`, via }), '', 0)
    })
  }
}

/** 差し替えた dns.lookup を、呼ぶときに読む */
const currentDnsLookup: LookupFunction = (hostname, options, callback) =>
  dns.lookup(hostname, options, callback)

// ---- net（http / https / tls / fetch / Postgres はここを通る）----

type ConnectOptions = {
  host?: string
  port?: number | string
  path?: string
  lookup?: LookupFunction
}

type ConnectDecision =
  | { kind: 'allow' }
  | { kind: 'block'; error: NetworkBlockedError }
  | { kind: 'rewrite'; args: unknown[] }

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

/** Node と同じ判定：数値にして 0 以上ならポート、そうでない文字列はパイプ（Unix ソケット）の名前 */
function isPipeName(value: unknown): boolean {
  return typeof value === 'string' && !(Number(value) >= 0)
}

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
  if (isPipeName(first)) return { kind: 'allow' }
  if (typeof first === 'number' || typeof first === 'string') {
    // (port, host, cb) は options の形に直して同じ判定をする
    const host = typeof rest[0] === 'string' ? rest[0] : undefined
    const callbacks = rest.filter((arg) => typeof arg === 'function')
    return decideOptions({ port: first, ...(host === undefined ? {} : { host }) }, callbacks)
  }
  if (first && typeof first === 'object') return decideOptions(first as ConnectOptions, rest)
  return { kind: 'allow' }
}

function decideOptions(options: ConnectOptions, rest: unknown[]): ConnectDecision {
  // Unix ソケット・名前付きパイプ（手元のプロセス間通信）。Node は path があればそちらを使う
  if (options.path) return { kind: 'allow' }
  // Node は空文字の host も localhost とみなす
  const host = options.host || LOCAL_HOSTNAME
  const target = `${host}:${options.port ?? ''}`
  const endpoint = { host, port: Number(options.port) }
  const config = currentConfig()
  const blocked = (): ConnectDecision => ({ kind: 'block', error: block({ target, via: 'net' }) })
  if (ipFamilyOf(host) !== undefined) {
    return isAllowedEndpoint(endpoint, config) ? { kind: 'allow' } : blocked()
  }
  // 名前で書いたテスト用 DB（Docker のサービス名など）は、OS の名前解決の結果を信じて通す。
  // localhost は名前解決をこちらで答える（下の包みを通る）
  if (isDatabaseEndpoint(endpoint, config) && !options.lookup && !isLocalhostName(host)) {
    return { kind: 'allow' }
  }
  // 許可した名前か、名前解決を差し替えている（サイト診断のテストが手元のサーバーに向けるやり方）ときは、
  // 解決した先で確かめる。それ以外は名前解決もせずに止める
  if (isAllowedName(host) || options.lookup) {
    const lookup = guardResolvedAddresses(options.lookup ?? currentDnsLookup, () => target, 'net')
    return { kind: 'rewrite', args: [{ ...options, lookup }, ...rest] }
  }
  return blocked()
}

function copyArrayWithSymbols(source: unknown[], items: unknown[]): unknown[] {
  const copy = [...items]
  for (const symbol of Object.getOwnPropertySymbols(source)) {
    Object.defineProperty(copy, symbol, { value: (source as never)[symbol], enumerable: false })
  }
  return copy
}

// ---- fetch（行き先の URL をエラーに出す）----

function guardFetch(): void {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = urlOf(input)
    if (url && !isAllowedUrl(url)) return Promise.reject(block({ target: url.href, via: 'fetch' }))
    return originalFetch(input, init)
  }
}

function urlOf(input: Parameters<typeof fetch>[0]): URL | undefined {
  const raw = input instanceof Request ? input.url : String(input)
  return URL.canParse(raw) ? new URL(raw) : undefined
}

/** data: など、ネットワークに出ないものは通す。名前の解決先はソケットの層で確かめる */
function isAllowedUrl(url: URL): boolean {
  const defaultPort = DEFAULT_PORTS[url.protocol]
  if (defaultPort === undefined) return true
  const endpoint = { host: url.hostname, port: url.port ? Number(url.port) : defaultPort }
  return isAllowedEndpoint(endpoint, currentConfig()) || isAllowedName(url.hostname)
}

// ---- 名前解決（問い合わせ自体が外に出る）----

/** DNS サーバーに直接問い合わせるもの（hosts ファイルを見ない）。名前を問わず止める */
const QUERY_METHODS = [
  ...Object.getOwnPropertyNames(dns.Resolver.prototype).filter(
    (name) => name.startsWith('resolve') || name === 'reverse',
  ),
  'lookupService',
]

type AnyFunction = (...args: unknown[]) => unknown

function guardDns(): void {
  const targets = [
    { target: dns, style: 'callback' },
    { target: dns.Resolver.prototype, style: 'callback' },
    { target: dns.promises, style: 'promise' },
    { target: dns.promises.Resolver.prototype, style: 'promise' },
  ] as const
  for (const { target, style } of targets) {
    for (const name of QUERY_METHODS) wrapDnsMethod(target, name, style, () => false)
    // lookup は OS の名前解決。IP をそのまま渡すと問い合わせはしない。localhost は OS に聞かずに答える
    wrapDnsMethod(target, 'lookup', style, (host) => isAllowedName(host) || net.isIP(host) !== 0)
  }
}

function wrapDnsMethod(
  target: object,
  name: string,
  style: 'callback' | 'promise',
  isAllowed: (host: string) => boolean,
): void {
  const original = (target as Record<string, unknown>)[name]
  if (typeof original !== 'function') return
  const guarded = function (this: unknown, ...args: unknown[]) {
    const host = String(args[0])
    if (name === 'lookup' && isLocalhostName(host)) return answerLocalhost(style, args.slice(1))
    if (isAllowed(host)) return (original as AnyFunction).apply(this, args)
    const error = block({ target: host, via: 'dns' })
    if (style === 'promise') return Promise.reject(error)
    const callback = args.findLast((arg) => typeof arg === 'function') as AnyFunction | undefined
    if (callback) process.nextTick(callback, error)
    return undefined
  }
  Object.defineProperty(target, name, { value: guarded, writable: true, configurable: true })
}

const LOCALHOST_ADDRESSES = [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 },
] as const

/**
 * localhost を OS に問い合わせずに解決する（hosts ファイルや OS の設定次第で DNS に問い合わせることがあるため）。
 * lookup(hostname, [options | family], [callback]) の形に合わせて返す
 */
function answerLocalhost(style: 'callback' | 'promise', rest: unknown[]): unknown {
  const options = typeof rest[0] === 'function' ? undefined : rest[0]
  const family = familyOf(
    typeof options === 'object' && options ? (options as { family?: unknown }).family : options,
  )
  const all =
    typeof options === 'object' && options !== null && (options as { all?: unknown }).all === true
  const addresses = LOCALHOST_ADDRESSES.filter((a) => family === 0 || a.family === family).map(
    (a) => ({ ...a }),
  )
  const [first] = addresses as [{ address: string; family: number }]
  if (style === 'promise') return Promise.resolve(all ? addresses : first)
  const callback = rest.findLast((arg) => typeof arg === 'function') as AnyFunction | undefined
  if (!callback) return undefined
  if (all) process.nextTick(callback, null, addresses)
  else process.nextTick(callback, null, first.address, first.family)
  return undefined
}

function familyOf(value: unknown): 0 | 4 | 6 {
  if (value === 4 || value === 'IPv4') return 4
  if (value === 6 || value === 'IPv6') return 6
  return 0
}

// ---- UDP ----

/** 送り先の名前解決を包み、解決した先（IP を書いた場合もここを通る）を確かめる */
function guardUdpOptions(
  typeOrOptions: dgram.SocketType | dgram.SocketOptions,
): dgram.SocketOptions {
  const options = typeof typeOrOptions === 'string' ? { type: typeOrOptions } : typeOrOptions
  const lookup = guardResolvedAddresses(
    (options.lookup as LookupFunction | undefined) ?? currentDnsLookup,
    (hostname) => hostname,
    'udp',
    isAllowedUdpAddress,
  )
  return { ...options, lookup } as dgram.SocketOptions
}

type UdpListener = (msg: Buffer, rinfo: dgram.RemoteInfo) => void

function guardUdp(): void {
  // createSocket と new dgram.Socket() の両方を包む
  const OriginalSocket = dgram.Socket as unknown as new (
    options: dgram.SocketOptions,
    listener?: UdpListener,
  ) => dgram.Socket
  // new で呼ばれるので、アロー関数にはできない
  function GuardedSocket(
    typeOrOptions: dgram.SocketType | dgram.SocketOptions,
    listener?: UdpListener,
  ): dgram.Socket {
    return new OriginalSocket(guardUdpOptions(typeOrOptions), listener)
  }
  GuardedSocket.prototype = OriginalSocket.prototype
  dgram.Socket = GuardedSocket as unknown as typeof dgram.Socket
  dgram.createSocket = GuardedSocket as unknown as typeof dgram.createSocket

  // 書いた送り先は、送る前にも確かめる（エラーをその場で投げる）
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

/**
 * UDP は送る前に自動で 0.0.0.0（::）に bind し、そのときも同じ名前解決を通る。
 * 未指定のアドレスは、行き先としても自分自身なので通す
 */
function isAllowedUdpAddress(address: string): boolean {
  return isLoopbackAddress(address) || address === '0.0.0.0' || address === '::'
}

/** 書いた送り先が、ループバックの IP か localhost か（address を省くと localhost に送る） */
function assertUdpAllowed(address: string | undefined, port: unknown): void {
  if (address === undefined || isLoopbackAddress(address)) return
  if (isLocalhostName(address)) return
  throw block({ target: `${address}:${String(port ?? '')}`, via: 'udp' })
}
