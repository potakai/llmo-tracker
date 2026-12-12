import { execFile } from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net, { type AddressInfo, type LookupFunction } from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  assertNoBlockedConnections,
  guardConfigFromEnv,
  installNetworkGuard,
  isAllowedEndpoint,
  isLoopbackAddress,
  takeBlockedConnections,
} from '../src/index'

// 実在しないドメイン（.invalid）と、文書用の IP（TEST-NET-3）。止まらなくても本物の API には届かない
const BLOCKED_HOST = 'blocked.example.invalid'
const BLOCKED_URL = `https://${BLOCKED_HOST}/v1/responses`
const BLOCKED_IP = '203.0.113.10'

const GUARD_MESSAGE = /外部へのネットワーク接続/

/** 投げられた（または reject された）エラーを返す。エラーにならなければ落とす */
async function errorOf(run: () => unknown): Promise<Error> {
  try {
    await run()
  } catch (error) {
    return error as Error
  }
  throw new Error('エラーになりませんでした')
}

/** 'error' を出すまで待つ（http のリクエスト・net のソケットなど） */
function errorEventOf(emitter: NodeJS.EventEmitter): Promise<Error> {
  return new Promise((resolve, reject) => {
    emitter.on('error', resolve)
    emitter.on('connect', () => reject(new Error('接続できてしまいました')))
    emitter.on('response', () => reject(new Error('応答が返ってきてしまいました')))
  })
}

/** エラー本体か、その cause（fetch は TypeError で包む）のメッセージ */
function messageOf(error: Error): string {
  const cause = error.cause instanceof Error ? ` / ${error.cause.message}` : ''
  return `${error.message}${cause}`
}

function blockedTargets(): string[] {
  return takeBlockedConnections().map((blocked) => blocked.target)
}

/** 名前を、決めた IP に解決する（サイト診断のテストと同じやり方）。IP はそのまま返す */
function lookupTo(target: string): LookupFunction {
  return (hostname, options, callback) => {
    const address = net.isIP(hostname) === 0 ? target : hostname
    const family = net.isIPv6(address) ? 6 : 4
    if (options.all) {
      ;(callback as unknown as (err: null, all: { address: string; family: number }[]) => void)(
        null,
        [{ address, family }],
      )
      return
    }
    callback(null, address, family)
  }
}

describe('外へのネットワーク接続は止まる', () => {
  it('fetch で外に出ようとすると、行き先の URL が分かるエラーになる', async () => {
    const error = await errorOf(() => fetch(BLOCKED_URL))

    expect(messageOf(error)).toMatch(GUARD_MESSAGE)
    expect(messageOf(error)).toContain(BLOCKED_URL)
    expect(blockedTargets()).toContain(BLOCKED_URL)
  })

  it('Request を渡す fetch でも止まる', async () => {
    const error = await errorOf(() => fetch(new Request(BLOCKED_URL, { method: 'POST' })))

    expect(messageOf(error)).toContain(BLOCKED_URL)
    expect(blockedTargets()).toContain(BLOCKED_URL)
  })

  it('http モジュールで外に出ようとすると、エラーになる', async () => {
    const error = await errorEventOf(http.get(`http://${BLOCKED_HOST}/`))

    expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toContain(`${BLOCKED_HOST}:80`)
  })

  it('https モジュールで外に出ようとすると、エラーになる', async () => {
    const error = await errorEventOf(https.request(BLOCKED_URL).end())

    expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toContain(`${BLOCKED_HOST}:443`)
  })

  it('net・tls で直接つなごうとすると、エラーになる', async () => {
    const netError = await errorEventOf(net.connect({ host: BLOCKED_HOST, port: 5432 }))
    const tlsError = await errorEventOf(tls.connect({ host: BLOCKED_HOST, port: 443 }))
    const portFirstError = await errorEventOf(net.connect(443, BLOCKED_IP))

    expect(netError.message).toMatch(GUARD_MESSAGE)
    expect(tlsError.message).toMatch(GUARD_MESSAGE)
    expect(portFirstError.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toEqual([
      `${BLOCKED_HOST}:5432`,
      `${BLOCKED_HOST}:443`,
      `${BLOCKED_IP}:443`,
    ])
  })

  it('名前解決を差し替えて外の IP に解決させても、つなぐ前に止まる', async () => {
    const request = http.get({ host: 'maru.example.com', port: 80, lookup: lookupTo(BLOCKED_IP) })

    const error = await errorEventOf(request)

    expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toContain(`maru.example.com:80 → ${BLOCKED_IP}`)
  })

  it('名前解決だけでも、外の名前は引かない', async () => {
    const lookupError = await errorOf(() => dns.promises.lookup(BLOCKED_HOST))
    const resolveError = await errorOf(() => dns.promises.resolveTxt(BLOCKED_HOST))
    const resolverError = await errorOf(() => new dns.promises.Resolver().resolve4(BLOCKED_HOST))
    const callbackError = await new Promise<Error | null>((resolve) =>
      dns.resolve4(BLOCKED_HOST, (error) => resolve(error)),
    )

    for (const error of [lookupError, resolveError, resolverError, callbackError]) {
      expect(error?.message).toMatch(GUARD_MESSAGE)
    }
    expect(blockedTargets()).toEqual(Array(4).fill(BLOCKED_HOST))
  })

  it('UDP で外に送ろうとすると、エラーになる', async () => {
    const socket = dgram.createSocket('udp4')
    try {
      const error = await errorOf(() => socket.send('ping', 53, BLOCKED_IP))

      expect(error.message).toMatch(GUARD_MESSAGE)
      expect(blockedTargets()).toContain(`${BLOCKED_IP}:53`)
    } finally {
      socket.close()
    }
  })
})

describe('許可した名前を使った抜け道も止まる', () => {
  it('名前解決を差し替えて localhost を外の IP に向けても、つなぐ前に止まる', async () => {
    const request = http.get({ host: 'localhost', port: 80, lookup: lookupTo(BLOCKED_IP) })

    const error = await errorEventOf(request)

    expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toContain(`localhost:80 → ${BLOCKED_IP}`)
  })

  it('空白の付いた数字の文字列も、Node と同じくポートとして扱って止める', async () => {
    const socket = new net.Socket()
    const error = await errorEventOf(socket.connect(' 443 ' as unknown as number, BLOCKED_IP))

    expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toContain(`${BLOCKED_IP}: 443 `)
  })

  it('localhost でも、DNS サーバーに問い合わせる名前解決は止まる', async () => {
    const errors = [
      await errorOf(() => dns.promises.resolve4('localhost')),
      await errorOf(() => dns.promises.reverse('127.0.0.1')),
      await errorOf(() => dns.promises.lookupService('127.0.0.1', 22)),
    ]

    for (const error of errors) expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toEqual(['localhost', '127.0.0.1', '127.0.0.1'])
  })

  it('末尾にドットを付けた 127.0.0.1. は名前として解決されるので、外の IP に向けると止まる', async () => {
    const request = http.get({ host: '127.0.0.1.', port: 80, lookup: lookupTo(BLOCKED_IP) })

    const error = await errorEventOf(request)

    expect(error.message).toMatch(GUARD_MESSAGE)
    expect(blockedTargets()).toContain(`127.0.0.1.:80 → ${BLOCKED_IP}`)
  })

  it('テスト用 DB の接続先（localhost:5432）でも、名前解決を差し替えて外に向けると止まる', async () => {
    installNetworkGuard({ databaseEndpoint: { host: 'localhost', port: 5432 } })
    try {
      const socket = net.connect({ host: 'localhost', port: 5432, lookup: lookupTo(BLOCKED_IP) })

      const error = await errorEventOf(socket)

      expect(error.message).toMatch(GUARD_MESSAGE)
      expect(blockedTargets()).toContain(`localhost:5432 → ${BLOCKED_IP}`)
    } finally {
      installNetworkGuard(guardConfigFromEnv(process.env))
    }
  })

  it.each([
    ['createSocket', (options: dgram.SocketOptions) => dgram.createSocket(options)],
    [
      'new dgram.Socket',
      (options: dgram.SocketOptions) =>
        new (dgram.Socket as unknown as new (o: dgram.SocketOptions) => dgram.Socket)(options),
    ],
  ])('UDP（%s）で名前解決を差し替えて外の IP に向けても、送る前に止まる', async (_, create) => {
    const socket = create({
      type: 'udp4',
      lookup: lookupTo(BLOCKED_IP) as dgram.SocketOptions['lookup'],
    })
    try {
      const error = await new Promise<Error | null>((resolve) =>
        socket.send('ping', 53, 'localhost', (sendError) => resolve(sendError)),
      )

      expect(error?.message).toMatch(GUARD_MESSAGE)
      expect(blockedTargets()).toContain(`localhost → ${BLOCKED_IP}`)
    } finally {
      socket.close()
    }
  })
})

describe('手元への接続は通る', () => {
  let server: http.Server
  let port: number

  beforeAll(async () => {
    server = http.createServer((_req, res) => res.end('ok'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  function getBody(options: http.RequestOptions): Promise<string> {
    return new Promise((resolve, reject) => {
      http
        .get(options, (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => resolve(body))
        })
        .on('error', reject)
    })
  }

  it('fetch で 127.0.0.1・localhost の手元のサーバーに届く', async () => {
    const byIp = await fetch(`http://127.0.0.1:${port}/`)
    const byName = await fetch(`http://localhost:${port}/`)

    expect(await byIp.text()).toBe('ok')
    expect(await byName.text()).toBe('ok')
    expect(blockedTargets()).toEqual([])
  })

  it('host を空文字にした接続は、Node と同じく localhost とみなして通す', async () => {
    const socket = net.connect({ host: '', port })

    await new Promise<void>((resolve, reject) => {
      socket.on('connect', resolve)
      socket.on('error', reject)
    })
    socket.destroy()

    expect(blockedTargets()).toEqual([])
  })

  it('名前解決を差し替えて手元に向けた接続は通る（サイト診断のテストのやり方）', async () => {
    const body = await getBody({
      host: 'maru.example.com',
      port,
      lookup: lookupTo('127.0.0.1'),
      agent: false,
    })

    expect(body).toBe('ok')
    expect(blockedTargets()).toEqual([])
  })

  it('localhost の名前解決は、OS に問い合わせずループバックを返す', async () => {
    const one = await dns.promises.lookup('localhost')
    const all = await dns.promises.lookup('localhost.', { all: true })
    const ipv6 = await dns.promises.lookup('localhost', { family: 6 })
    const byCallback = await new Promise<string>((resolve, reject) =>
      dns.lookup('localhost', 4, (error, address) => (error ? reject(error) : resolve(address))),
    )

    expect(one).toEqual({ address: '127.0.0.1', family: 4 })
    expect(all).toEqual([
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ])
    expect(ipv6).toEqual({ address: '::1', family: 6 })
    expect(byCallback).toBe('127.0.0.1')
    expect(blockedTargets()).toEqual([])
  })
})

describe('許可する接続先', () => {
  const configOf = (url: string) => guardConfigFromEnv({ TEST_DATABASE_URL: url })

  it('テスト用 DB は、ホストとポートの組で許可する', () => {
    const config = configOf('postgres://llmo:secret@db.internal:6543/llmo_test')

    expect(isAllowedEndpoint({ host: 'db.internal', port: 6543 }, config)).toBe(true)
    expect(isAllowedEndpoint({ host: 'DB.internal.', port: 6543 }, config)).toBe(true)
    expect(isAllowedEndpoint({ host: 'db.internal', port: 80 }, config)).toBe(false)
  })

  it('テスト用 DB を IP で書いても許可し、ポートを省いたら 5432 とみなす', () => {
    const ipv4 = configOf('postgres://llmo:secret@10.0.0.5/llmo_test')
    const ipv6 = configOf('postgres://llmo:secret@[fd00::5]:5432/llmo_test')

    expect(isAllowedEndpoint({ host: '10.0.0.5', port: 5432 }, ipv4)).toBe(true)
    expect(isAllowedEndpoint({ host: '10.0.0.5', port: 443 }, ipv4)).toBe(false)
    expect(isAllowedEndpoint({ host: 'fd00::5', port: 5432 }, ipv6)).toBe(true)
  })

  it('ループバックの IP はどのポートも許可し、それ以外は許可しない', () => {
    const config = guardConfigFromEnv({})

    expect(isAllowedEndpoint({ host: '127.0.0.1', port: 3000 }, config)).toBe(true)
    expect(isAllowedEndpoint({ host: '::1', port: 3000 }, config)).toBe(true)
    expect(isAllowedEndpoint({ host: '::ffff:127.0.0.1', port: 3000 }, config)).toBe(true)
    expect(isAllowedEndpoint({ host: BLOCKED_IP, port: 443 }, config)).toBe(false)
    expect(config.databaseEndpoint).toBeUndefined()
  })

  it('IPv6 のループバックは、どの書き方でもループバックとみなす', () => {
    for (const address of ['::1', '0::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
      expect(isLoopbackAddress(address), address).toBe(true)
    }
    for (const address of ['127.0.0.1.', '::2', '::ffff:7f00:1.', 'localhost', BLOCKED_IP]) {
      expect(isLoopbackAddress(address), address).toBe(false)
    }
  })

  it('テスト用 DB を IPv6 で書いたときは、書き方が違っても同じアドレスなら許可する', () => {
    const config = configOf('postgres://llmo:secret@[fd00:0:0::5]:5432/llmo_test')

    expect(isAllowedEndpoint({ host: 'fd00::5', port: 5432 }, config)).toBe(true)
  })

  it('URL にポートがなければ、ドライバーと同じく PGPORT を使う', () => {
    const config = guardConfigFromEnv({
      TEST_DATABASE_URL: 'postgres://llmo:secret@db.internal/llmo_test',
      PGPORT: '6543',
    })

    expect(isAllowedEndpoint({ host: 'db.internal', port: 6543 }, config)).toBe(true)
    expect(isAllowedEndpoint({ host: 'db.internal', port: 5432 }, config)).toBe(false)
  })

  it('テスト用 DB の接続先が URL として読めなければ、エラーにする', () => {
    expect(() => configOf('not a url')).toThrow(/TEST_DATABASE_URL/)
  })
})

describe('止めた接続があると、テストが落ちる', () => {
  it('止めた接続が残っていれば、行き先を出してエラーにする（globalSetup で使う）', async () => {
    await fetch(BLOCKED_URL).catch(() => undefined)

    expect(() => assertNoBlockedConnections()).toThrow(BLOCKED_URL)
    expect(() => assertNoBlockedConnections()).not.toThrow()
  })

  const execFileAsync = promisify(execFile)
  const here = path.dirname(fileURLToPath(import.meta.url))
  const vitestBin = path.join(
    path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
    'vitest.mjs',
  )

  it('エラーを握りつぶしても、止めた行き先を出してテストが落ちる', async () => {
    // 外側の vitest の環境変数を渡すと、内側の vitest が自分を子だと思い込むので外す
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
    )

    const result = await execFileAsync(
      process.execPath,
      [vitestBin, 'run', '--config', path.join(here, 'fixtures/vitest.config.ts')],
      { cwd: path.join(here, 'fixtures'), env, timeout: 60_000 },
    ).then(
      ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
      (error: { code: number; stdout: string; stderr: string }) => ({
        code: error.code,
        output: error.stdout + error.stderr,
      }),
    )

    expect(result.code).not.toBe(0)
    expect(result.output).toContain('https://blocked.example.invalid/leak')
  }, 60_000)
})
