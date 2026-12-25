# Google Play — Data safety answers (الإجابات المقترحة لنموذج أمان البيانات)

Based on the code in this repository (server.ts, server/push.ts, src/). Review before submitting.

## General
| Question | Answer |
|---|---|
| Does the app collect or share user data? | Yes, collects. **No sharing** with third parties (processors acting on our behalf — hosting, Firebase, SMS, TURN — are not "sharing" under Play's definition). |
| Is all data encrypted in transit? | **Yes** (HTTPS/WSS only; `usesCleartextTraffic=false`). |
| Can users request data deletion? | **Yes** — in-app (Settings → Account → Delete account) and web: `/delete-account.html`. |
| Independent security review | No |

## Data types collected
| Category | Type | Collected | Optional? | Purpose |
|---|---|---|---|---|
| Personal info | Name (display name) | Yes | Required | App functionality, Account management |
| Personal info | Email address | Yes | Optional (Google sign-in / recovery email) | Account management |
| Personal info | User IDs | Yes | Required | App functionality, Account management |
| Personal info | Phone number | Yes | Required | Account management, Fraud prevention/security |
| Messages | Other in-app messages | Yes | Required | App functionality |
| Photos and videos | Photos, Videos | Yes | Optional (user-sent) | App functionality |
| Audio | Voice or sound recordings | Yes | Optional (voice messages) | App functionality |
| Files and docs | Files and docs | Yes | Optional | App functionality |
| Location | Approximate & Precise location | Yes | Optional (only when the user shares location in a chat) | App functionality |
| App activity | Other user-generated content (statuses, profile bio) | Yes | Optional | App functionality |
| Device or other IDs | Device or other IDs (FCM push token) | Yes | Required for notifications | App functionality |
| App info and performance | Diagnostics (server request logs, 14-day retention) | Yes | Required | Analytics/diagnostics of app performance |

**Not collected:** contacts, calendar, health, financial info, web browsing, installed apps, audio/video of calls (not recorded).

Processing is ephemeral? **No** for messages/media (stored until deleted); statuses auto-delete after 24h.
