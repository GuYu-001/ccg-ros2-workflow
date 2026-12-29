import { appendFileSync, readFileSync } from 'node:fs'

// Consume npm's verbose stream privately. Only bounded, fixed labels leave
// this process. GitHub OIDC availability alone does not prove npm accepted it.
const [mode, status] = process.argv.slice(2)
if (!['dry', 'live'].includes(mode) || !/^\d+$/.test(status)) throw new Error('Missing publish mode or exit status')
const output = readFileSync(0, 'utf8').replace(/\x1b\[[0-9;]*m/g, '')
const exchange = /\bPOST\s+(\d{3})\s+https:\/\/registry\.npmjs\.org\/-\/(?:npm\/v1\/)?oidc\/token\/exchange\/package\/ccg-ros2-workflow(?=\s|$)/gi
const codes = Array.from(output.matchAll(exchange), match => Number(match[1]))
const authFailed = codes.some(code => code >= 400)
  || /\b(?:ENEEDAUTH|E401|E403)\b|(?:oidc|token exchange)[^\n]{0,100}(?:failed|rejected|denied)/i.test(output)
const identity = authFailed ? 'failed' : codes.some(code => code >= 200 && code < 300) ? 'verified' : 'unverified'
const staged = mode === 'live' && status !== '0' && /Cannot publish over previously staged version/i.test(output)
const ok = !authFailed && (status === '0' || staged)
const delivery = mode === 'dry' ? 'not-published' : !ok ? 'failed' : staged ? 'staged' : 'pending'
appendFileSync(process.env.GITHUB_OUTPUT, 'identity=' + identity + '\ndelivery=' + delivery + '\n')
console.log('npm OIDC exchange', identity, '· delivery', delivery)
if (authFailed) console.error('::error::npm identity exchange failed. Check GuYu-001/ccg-ros2-workflow, publish.yml and environment npm-publish in the Trusted Publisher settings.')
else if (!ok) console.error('::error::npm command failed. Exit code ' + status + '. Check package availability before retrying.')
else if (identity === 'unverified') console.log('::warning::No successful npm OIDC exchange observed. This run does not verify publisher identity.')
if (!ok) process.exitCode = 1
