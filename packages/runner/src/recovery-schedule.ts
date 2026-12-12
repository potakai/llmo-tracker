import { DEFAULT_STALE_AFTER_MINUTES } from './recover'
import { DEFAULT_SERP_STALE_AFTER_MINUTES } from './serp-limits'
import { DEFAULT_SITE_AUDIT_STALE_AFTER_MINUTES } from './site-audit/limits'

/**
 * 止まったものの回収（recover-stale-runs・recover-stale-serp・recover-stale-site-audits）を動かす間隔。
 *
 * 回収のジョブは /api/inngest の呼び出し回数のほとんどを占めていた（10 分・10 分・30 分ごとで 1 日約 330 回）。
 * ふつうはジョブが自分で閉じる（execute-run・execute-site-audit の onFailure、serp-daily の give-up）ので、
 * 回収が拾うのは、ジョブが取り消された・落ちたなどで残ったものだけ。1 時間ごとにしても困らない。
 *
 * 取り残したものが閉じるまでの最長 = 止まったとみなすまでの時間 + この間隔：
 * - run：30 分 + 1 時間 = 1 時間 30 分（そのブランドの次の実行が、最長これだけ止まる）
 * - Google の検索の行：3 時間 + 1 時間 = 4 時間（毎朝のジョブの期限 2 時間 < 回収の期限 3 時間 は変わらない）
 * - サイト診断：2 時間 + 1 時間 = 3 時間
 *
 * 間隔を変えるときは、cron の式もそろえること（テストで確かめている）
 */
export const RECOVERY_INTERVAL_MINUTES = 60

/**
 * 毎時 30 分。3 つの回収とも同じ式を使う。
 * 毎時 0 分にしないのは、毎日の計測（6 時）・毎週のサイト診断（月曜 5 時）の作成と重ならないようにするため。
 * 作成の INSERT は、そのブランドで動いている run・診断があると一意制約で見送られ、あとでやり直さない。
 * なお、作成（createDailyRuns・createScheduledSiteAudits）は作る前に自分でも回収するので、
 * 作成の時点で止まったとみなせるものは、閉じてから作る（回収のジョブがまだ拾っていなくても見送られない）
 */
export const RECOVERY_CRON = '30 * * * *'

/** 取り残したものが、止まってから回収で閉じるまでの最長の時間（分） */
export const MAX_MINUTES_UNTIL_RECOVERED = {
  run: DEFAULT_STALE_AFTER_MINUTES + RECOVERY_INTERVAL_MINUTES,
  serp: DEFAULT_SERP_STALE_AFTER_MINUTES + RECOVERY_INTERVAL_MINUTES,
  siteAudit: DEFAULT_SITE_AUDIT_STALE_AFTER_MINUTES + RECOVERY_INTERVAL_MINUTES,
} as const
