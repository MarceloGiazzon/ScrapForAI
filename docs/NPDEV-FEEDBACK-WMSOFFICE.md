# Feedback to NPDev: standing up a generated FinalApp (WmsOffice) for automated testing

**From:** ScrapForAI, while turning ledger bugs REG-216 / REG-218 into regression-vault items (2026-11-03).
**App:** `NPDev\Build\generated-finalapps\wmsoffice\App` (model `wmsoffice.core` 0.2.0, built 2026-09-29, jar sha256 `ab56a129…`).
**Goal of the consumer:** an AI agent, with no human in the loop, must start the app, create a user with a password it
chooses, log in through the real UI, and run browser tests against it every night for weeks.

That should take one command. It took two sessions, an RSA key pair, four environment variables, an undocumented endpoint
and one database wipe. The parts that cost the most come first in the list below. Each item has what happened, why it hurt an agent and a
concrete fix. Nothing in this document was changed in the NPDev repository.

---

## 1. The documented path cannot produce a user who can log in through the UI

**What happened.** `App/README.md` and `_ops/README_RUNBOOK.md` describe one auth story: the launcher provisions an
`X-Api-Key` (`secrets/api-key.env`). Following it, `login.html` is served but every login answers `missing_api_key`. Nothing
in the page, the response or the console output says "this page needs `NPDEV_AUTH_MODE=jwt`".

**Why it hurts.** The UI login is the only thing a browser test can drive, and an agent cannot set a header in a login form.
The agent concluded "wrong password" and then "broken build" before it found JWT mode in a comment in `.env.example`.

**Fix.**
- Make `missing_api_key` on `/api/auth/login` say what the login page needs, for example
  `{"error":"login_disabled_in_apikey_mode","hint":"set NPDEV_AUTH_MODE=jwt (see _ops/README_RUNBOOK.md#ui-login)"}`.
- Add a "UI login / test user" section to the runbook (see item 3).

## 2. JWT mode is four environment variables, and the launcher ignores the keys it ships

**What happened.** JWT mode needs `NPDEV_AUTH_MODE`, `NPDEV_AUTH_JWT_ISSUER`, `NPDEV_AUTH_JWT_AUDIENCE`,
`NPDEV_AUTH_JWT_PUBLICKEYPATH` and `NPDEV_AUTH_JWT_PRIVATEKEYPATH`. A key pair already sits in `App\wmsoffice-keys\`, but no
launcher looks at it. `.env.example` itself warns that `..._PRIVATE_KEY_PATH` (the spelling anyone would guess) **silently
does nothing**.

**Why it hurts.** A silent no-op on a misspelled security setting is the worst kind of failure for an agent: the app boots
"fine", in the wrong mode.

**Fix.**
- `Run-FinalApp.ps1 / Start-App.ps1 -Auth jwt`: use `wmsoffice-keys\` when present, generate a throwaway pair when not, and
  default issuer and audience for local use.
- Refuse to start when an unknown `NPDEV_AUTH_JWT_*` variable is set. Don't ignore it.
- Print the effective auth mode at boot and expose it in `/actuator/info` (today it shows `authEnabled` only).

## 3. Creating the first user is undocumented, and you get one try

**What happened.** The only way to get a UI user on a fresh database is `POST /api/auth/bootstrap-admin`. It appears in no
README. It was found by reading `JwtBearerAuthFilter.java`. It needs `displayName` as well as `username`/`password`
(this too was learned by trial). It works **once per tenant**, with no idempotent "ensure this user" and no reset short of
deleting `data\`. Here, the vault write that was meant to store the password failed after the bootstrap succeeded. The password was
gone, and the only way back was to stop the app and wipe the database.

**Why it hurts.** Anything that runs once and can't be undone forces an agent to be perfect on the first attempt. Test setup
should be repeatable.

**Fix.**
- Document `bootstrap-admin` (body, once-only rule, the tenant it lands in: `dev`) in the runbook.
- Add a local-only, repeatable seed. Either `_ops\Ensure-TestUser.ps1 -User x -PasswordFromStdin`, or an idempotent
  `POST /api/auth/bootstrap-admin` that sets the password of an existing admin when the app runs with the `dev` profile.
- Or a start flag: `Start-App.ps1 -Auth jwt -AdminUser admin -AdminPasswordFromStdin`.

## 4. Running the app writes into the generated output

**What happened.** `Start-App.ps1` opens the H2 database in `App\data\`. It writes `logs\`, `runtime-data\`, `app.pid`,
`npdev-run-app-progress.json`, `secrets\api-key.env` and `SUPER_USER_KEY.txt` inside the generated app folder. To keep the
NPDev build untouched (and get an empty database), the agent had to copy the whole 150 MB folder first.

**Why it hurts.** A test environment and the build artifact share one folder. A test run can change what the next generator
run sees, and an agent can't tell which files are output and which are state.

**Fix.** Add `-DataDir <path>` (or `NPDEV_DATA_DIR`) to the launchers so state can live outside the app. A
`-FreshDb` switch would make the copy unnecessary.

## 5. Where the Super User key goes depends on which launcher you used

Three answers in one app. `.env.example` says `./secrets/SUPER_USER_KEY.txt`. `Start-App.ps1` moves it to
`_ops\SUPER_USER_KEY.txt`. With `Run-FinalApp.ps1` it stays in the app root. `App\README.md` just says "`SUPER_USER_KEY.txt`".
**Fix:** pick one place, write it in every document, and print it at boot (the path, never the key).

## 6. `Start-App.ps1` never returns to a caller that captures its output

**What happened.** Called from a tool that captures stdout (the normal way an agent runs a command), `Start-App.ps1`
did not return for four minutes, although the app reported UP after a few seconds. The call ended the moment the JVM was
stopped, so the child JVM keeps the parent's output handle open.

**Why it hurts.** The script promises "background, waits for health, returns". For an agent it blocks until a timeout, which
looks like a hung start.

**Fix.** Start the JVM fully detached, without inherited handles (for example `Start-Process` from a
`cmd /c start /b` wrapper, or `ProcessStartInfo` with `UseShellExecute=true`), and add a regression test that runs the
script under a captured pipe.

## 7. Small inaccuracies that cost time

- `App\README.md` says "Open http://localhost:8080". This app is on **8100**. The generator knows the port, so it should write it.
- `/actuator/info` reports `npdev.commit: "UNKNOWN"` and `npdev.generator.tag: "UNKNOWN"`. A test result needs a build
  id, so the agent hashed the jar (`wmsoffice-20260929.ab56a129`). Fill in commit and tag, and add a digest of the model
  (`model.json` sha256). That one value ties a test result to exactly what was generated.
- A private key (`wmsoffice-keys\jwt-private-pkcs8.pem`) ships inside the generated output. Fine for a local throwaway, but say so
  in a README next to it, and keep it out of anything that gets copied or packaged.

## 8. Things that make the generated UI hard to test

- **The login URL contains the destination.** `login.html?next=%2Fnpdev-business-ui%2F...` includes `npdev-business-ui`, so a
  "URL contains" check passed while the login had **failed**. Every generated shell should expose a stable "signed in and
  ready" marker, for example `<body data-npdev-ready="true">` or `#npdev-shell-ready`, and the testing guide should tell tests to wait for it.
- **Grid state is only in `<input>` values.** The REG-218 grid holds each row's `divergente` flag in an editable input, so
  reading it needs in-page JavaScript. Mirror the row state into attributes, for example `<tr data-row-state="divergent">`.
- **No seed data.** WMS-12 ("login lands on seeded panels") cannot become a test, because the ledger does not describe the
  seed and the app ships none. A `_ops\Seed-Demo.ps1` (or seed files per model) would make it testable.

## 9. Testing "who can do what" (found building the first permission matrix, 2026-11-03)

- **A second user with a non-admin role cannot be made without the admin's password.** `POST /api/auth/create-user` (the only
  endpoint that takes a `roleName`) needs an ADMIN JWT, and the "Novo Estabelecimento" page that wraps it hard-codes
  `roleName: 'ADMIN'`. The super-user key can reset an existing user's password, add a role to one, but cannot create a user.
  Here the admin password had to be reset through the super-user key first. A test harness should not have to rotate the
  admin to add a viewer. Fix: let `PUT /api/admin/tenants/{tenant}/users/{name}` (super-user key) create the user with a role, or add a `-Seed` role set.
- **The login page and the admin API disagree on the tenant.** `login.html` pre-fills `trial`; the bootstrapped users live in
  tenant `dev`, and `GET /api/admin/tenants/trial/users` answers `200` with no users instead of saying the tenant has no
  identity data. An unknown or empty tenant should be a `404`, or at least say which tenants exist.
- **The static pages do not check the role at all.** `properties.html`, `model-authoring.html`, `model-surface.html`,
  `control-panel.html` and `novo-estabelecimento.html` open for the restricted `USER` role exactly as for ADMIN (HTTP 200, no
  redirect, no "not authorized" text). The gate is only on the API (`/api/identity_users` answers 403 to `USER`, as it should).
  Whether `USER` should see those pages is a product decision, but today a UI test can only tell the roles apart through the API.
- **No role marker in the page.** The shell knows `/api/me` roles but renders nothing a test can select, such as
  `<body data-role="USER">`. With one, a `control` probe ("is the New Workspace button hidden for USER?") would not need in-page JavaScript.
- **`roleName` is upper-cased silently.** `create-user` stores `USER` while `dev.permissions.json` grants are for `user`; it works
  (the `identity_users` denial and the business reads both behave), but nothing says the match is case-insensitive.

## 10. The first plugin calls after a pause take 0.5 to 1.3 s; a warm call takes 5 to 10 ms (found 2026-11-10, from a performance alert)

**What happened.** ScrapForAI's performance series flagged `reg-218` ("Importar Contagem (Parse)"): the step that waits for the grid after the click went from about 50 ms to about 850 ms,
12 times slower, **on the same build** (`2026-09-29T132447.379129900Z`) and in the same JVM (the log file shows one process since 2026-11-03). It was not a regression. The time is inside the server:

| When | Plugin call (`phase=start` to `phase=finish` in the app's own log) |
|---|---|
| 2026-11-05 02:08, two calls 10 s apart | 1328 ms, 1165 ms |
| 2026-11-05 02:13 to 02:16, 22 calls 9 s apart | 0 to 37 ms (about 10 ms) |
| 2026-11-08 20:08, 20:13, 20:52; 11-09 02:00; 11-10 02:00 (each after minutes or hours without a call) | 1180, 600, 463, 466, 635 ms |
| 2026-11-10 23:05:50, then 25 s later, then 13 s later (a controlled run, three browser runs in a row) | 650 ms, 478 ms, **5 ms** |

**Checked, not inferred:** in the controlled run the browser measured the same call (`performance` resource timing of the `fetch`): 680 ms total with 679 ms before the first byte, so the wait is the server's,
not the page's, the network's or the grid's rendering. The 5 ms call and the 650 ms call send the same CSV. Nothing is logged between `phase=start` and `phase=finish`, so the log cannot say what the call
spends the time on.

**Inferred, not proven:** the first one or two plugin calls after a pause pay for something that the next ones do not (class loading or compiling the plugin's source, JIT, a sandbox that is set up per
call and then cached, or Windows trimming an idle process's memory). The 11-05 burst stayed fast for minutes of pauses while 11-08 was slow after four, so it is not a simple timeout.

**Why it hurts.** The first click after a quiet period is the one a person (and every nightly test) always sees. A test with a 1 s expectation on an import passes in a burst and fails at 02:00; a performance
series built from bursts calls the nightly run a regression.

**Fix.** Say in the log what the call does (`phase=load`/`phase=compile` with times) and either keep that work cached for the life of the process or do it once at boot, before `/actuator/health` says UP.
If the cost is meant (a sandbox per call), put the expected cold time in the plugin documentation, so a test can allow for it.

**What ScrapForAI learned from it** (not NPDev's to fix): a baseline made of back-to-back runs and a "recent" made of nightly runs are two different populations, and the analysis compared them. Until the
series separates runs by how they were started (or by the time since the previous run), a `slower` alert on a routine that has both kinds is a question to check against the application's own log, not a verdict.

## 11. The business shell asks for the UI bundle of all 27 concepts before it looks for a token (found 2026-11-10 in the evidence of a passing run)

**What happened.** Opening `/npdev-business-ui/index.html` with nobody signed in, in the first fraction of a second the shell sends `GET /api/me`, `/api/properties`, `/api/properties/scopes` and `/api/workspace_menus`
(all `401`), and then one `GET /api/v1/runtime/metadata/ui/bundle?concept=<X>` for each of the 27 concepts of the model, then redirects to `login.html`, which aborts the ones still in flight. One passing run of a
logged-in routine had 73 failed requests (26 answered 401, 36 `net::ERR_ABORTED`) and 18 to 33 console errors, and the console says `UI contract bundle unavailable for 'Area' (missing_bearer_token) -- falling back to the
generated manifest's own (unfiltered) field metadata` 27 times.

**Checked, not assumed:** it is not a retry loop. A page left on the login screen for 5 seconds made no further request, and the number of bundle requests equals the number of concepts. Only the first visit does this.

**Why it hurts.** Every run, of every routine, starts with dozens of red lines in the network and the console: a test that watches for failed requests or console errors has to learn to ignore them, and a real
401 later is lost among them. (ScrapForAI now treats the `net::ERR_ABORTED` ones as noise on `platform: npdev` and keeps the 401s.) The fallback to "unfiltered field metadata" also means the shell can build a
form from metadata the signed-in user would not have been given; that one is for NPDev to judge.

**Fix.** Check the token first and go to `login.html` before fetching anything else, or fetch a concept's bundle when that concept is opened.

---

## What one command should look like

Everything above collapses into one launcher contract. An agent could follow it with no human:

```powershell
'<password>' | pwsh _ops\Start-App.ps1 -Auth jwt -DataDir D:\tmp\wms-state -FreshDb `
    -AdminUser admin -AdminPasswordFromStdin -Seed demo
# prints: auth=jwt, url=http://localhost:8100, build=<model digest>, ready marker=#npdev-shell-ready
# returns as soon as /actuator/health is UP, even under a captured pipe
```

For the record, the setup that works today is in
[../examples/wmsoffice/README.md](../examples/wmsoffice/README.md#running-wmsoffice-for-this).
