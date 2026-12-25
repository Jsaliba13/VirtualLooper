# VirtualLooper backend

One small Node server (no dependencies) that serves the app and keeps games in sync between phones.

- Host phone creates a game and turns on **Live sync**. Anyone with the join code can **Watch** (view only).
- The host can give a player **scoring access** (a private link). That player can enter scores. Nobody else can.
- Updates reach every phone within a second or so (Server-Sent Events).

## Run it

1. Get the app file: open the VirtualLooper artifact and download it as HTML (or ask Claude to export it).
2. `node scripts/patch-app.js path/to/VirtualLooper.html`  (writes `public/index.html`)
3. `npm start`  then open http://localhost:3000
4. `npm test` runs the backend checks.

## Put it online (so friends can reach it)

Any host that runs Node or Docker works. The server keeps games in `DATA_DIR` (default `./data`), so attach a small persistent disk or volume there.

- **Render / Railway / Fly.io:** create a web service from this folder (Dockerfile included), set `DATA_DIR=/data`, mount a 1 GB volume at `/data`. Start command: `node server.js`.
- Use the https address it gives you as the game link. Players open that address on their phones.

## Updating the app later (no redeploy)

Keep building in the Claude artifact. When you want the new version live for your group:
1. Download the latest app HTML from the artifact.
2. Open `https://YOUR-SERVER/admin`, enter your `ADMIN_KEY`, choose the file, tap Upload.

Set `ADMIN_KEY` (a long random string) as an environment variable on the host. The upload is saved in `DATA_DIR`, so it survives restarts and redeploys. Saved games are untouched.

## Accounts and friends

- Players can create an account with an email and password (Settings, or the first screen on a new phone). Passwords are stored as salted scrypt hashes. There is no email check, so anyone can type an email that is not theirs.
- Signing in on any device loads the same profile, bag, home course, friends and games.
- Friend search finds people by name, or by their full email address. Each person can switch off "Let people find me" in Settings.
- Suggested friends are people who play in your games or are friends of your friends.
- Friend requests are sent and answered in Settings. Friends share their name and handicap, and are added to Golf Friends automatically.
- Account data is saved in `DATA_DIR/accounts.json`. Back it up with the rest of `DATA_DIR`.
- Not included: password reset, email verification, deleting an account. Sign-in attempts are rate limited.

## How access works

- Anyone with the join code can read a game. Join codes are random 6-character codes; treat them like a private link.
- The host's key is stored on the host's phone when the game goes live. If the host clears browser data they lose host control of that game.
- Scorer links carry a secret token. The host can revoke tokens through the API (`DELETE /api/games/CODE/scorers/TOKEN`).
- Scorers can only add or change scores. Settings, players and bets are host only.
- Tournament group scorers can only write scores for players in their own group (enforced on the server).
- Starting the next round of a multi-round tournament clears the scores; phones still on the old round are told to refresh instead of overwriting them.
- Joining by code: a player picks who they are from the players already in the game and asks for scoring access. The host approves or denies it (Manage Scorers). Approval makes that phone a scorer automatically; in a tournament they can only score their own group.
- The host can delete a game; it is removed from the server too.
- Games are deleted after 60 days without activity.

## API

| Call | Who |
| --- | --- |
| `PUT /api/games/CODE` body `{game}` | first call creates the game and returns `hostKey`; later calls need `x-vl-key` (host or scorer) |
| `DELETE /api/games/CODE` | host |
| `POST /api/games/CODE/claims` body `{playerId,label}` | anyone with the code; returns a private `claimId` |
| `GET /api/games/CODE/claims/ID` | the joiner (needs the `claimId`); returns status and, once approved, the scorer token |
| `GET /api/games/CODE/claims`, `POST .../claims/ID/approve`, `POST .../claims/ID/deny` | host |
| `GET /api/games/CODE` | anyone with the code |
| `GET /api/games/CODE/stream` | anyone with the code (live updates) |
| `POST /api/games/CODE/scorers` body `{playerId,label,group?}` | host, returns a scorer `token` |
| `DELETE /api/games/CODE/scorers/TOKEN` | host |

Not included yet: password reset, email verification, GHIN lookup, push notifications.
