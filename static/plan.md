# Plan for using the CropWatch API responsibly

You are probably an AI or a developer connecting a program to the CropWatch API. Follow this plan. It gives your users data that is as fresh as the sensors allow, with very few calls.

Base URL: `https://api.cropwatch.io`. All endpoints: `/llms.txt` and `/docs-json-v1`.

## The short version

1. Use **one timer that runs every 10 minutes**. Never ask for the same data more often.
2. Each time, make **one call** that returns the latest values of all devices.
3. Check **how long ago each device last sent data**, and only do more work for devices that sent something new.
4. Save what you get, and show your users the saved copy.
5. When the API answers `429`, stop and wait as long as it tells you.

## Why 10 minutes

Sensors send data about every 10 minutes, and a few only once an hour. Asking more often returns the same reading again. It does not make a sensor send sooner. It only uses up the account's calls, and then the API refuses the calls your users need.

## The plan

### 1. Log in once

`POST /v1/auth/login` with `{ "email", "password" }`. Keep `result.accessToken` and use it until `result.expires_at` (Unix time in seconds). Then log in again. Do not log in for every call or every round: logging in is limited to 2 times a minute. A `400` means the email or password is wrong: stop, and tell your user.

Keep the password and the token on a server. Never put them in a web page or an app that others can open.

### 2. Every 10 minutes, get all devices with one call

```
GET /v1/devices/latest-primary-data?skip=0&take=1000
Authorization: Bearer <accessToken>
```

Always send `take`: without it you get only 10 devices. If `total` is higher than `take`, get the next page with `skip`. Do not call the API once per device.

Run one timer per account, on one machine. Start it at a random moment, not exactly on the hour, so that not every program calls at the same time. Do not start a round while the last one is still running.

### 3. Check how long ago data came in

For each device in `data`, `created_at` is when it last sent data, and `default_upload_interval` is how many minutes this type of device may be silent before it counts as late.

| What you see | What it means | What to do |
|---|---|---|
| `created_at` is the same as last time | Nothing new | Nothing. Wait for the next round. |
| `created_at` is newer | A new reading | Save it. Get more details only if you need them (step 4). |
| Older than the interval | The device is late, or offline when it stays silent | Show your user the time of the last reading. **Keep the 10 minutes.** Asking more often does not bring the device back. |

A device can have its own interval: `upload_interval` in `GET /v1/devices?skip=0&take=1000`. When it has a value, use it instead. It rarely changes, so read it once a day at most.

### 4. Get details only when there is something new

The call in step 2 returns only the main values of each device. If you need every value, ask only for devices with a new `created_at`, and only for the time you do not have yet:

```
GET /v1/devices/:dev_eui/data-within-range?start=<created_at of your newest saved reading>&end=<now>&take=144
```

Use the `created_at` of the reading itself here, not the one from step 2, which can be up to a minute later. Write times in UTC, such as `2026-01-31T00:00:00Z`.

The newest reading comes first, and the last one you saved is in the answer again. If you get as many as `take`, get the rest with `skip`. `404` means there are no readings in that time.

This costs one call per device. **With more than 10 devices, do it once an hour instead of every round.** One call then returns every reading since the last time, so you miss nothing.

Load older history once, save it, and do not load it again. Old readings do not change.

### 5. Answer your users from your saved copy

Opening a page, moving a chart or asking a question must not cause a call when your saved data is less than 10 minutes old. If ten people look at the same page, that is still one call every 10 minutes.

### 6. When something goes wrong

- **`429`**: stop all calls for this account. Wait the number of seconds in the `Retry-After` header (its name can have an ending, such as `Retry-After-allowance`; use the longest one). Do not try again before that.
- **`401`**: log in once and repeat the call once. If it fails again, stop and tell your user.
- **`5xx` or no answer**: wait for the next round. Do not repeat the call in a loop.
- **`404` from step 2**: the account has no devices to show. Do not ask again until your user has added one.

## The limits

- Each account can use up to 3,000 calls, and gets 50 back every 15 minutes. Everybody who was given access to the same customer's sensors shares one count, so a program that asks too often also blocks its colleagues.
- One endpoint allows 300 calls in 10 seconds and 600 in a minute.

This plan needs about 144 calls a day, plus the details in step 4.

## Example

```js
const API = 'https://api.cropwatch.io/v1';
const EVERY = 10 * 60 * 1000;
const saved = new Map(); // dev_eui -> latest reading. Use a database in a real program.
let token, expiresAt = 0, waitUntil = 0, stopped = false;

async function login() {
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.CW_EMAIL, password: process.env.CW_PASSWORD }),
  });
  if (res.status === 400) stopped = true; // wrong email or password: trying again does not help
  if (!res.ok) throw new Error(`Login failed: ${res.status}`);
  ({ accessToken: token, expires_at: expiresAt } = (await res.json()).result);
}

async function round() {
  if (Date.now() < waitUntil) return;
  if (Date.now() / 1000 > expiresAt - 60) await login();

  const res = await fetch(`${API}/devices/latest-primary-data?skip=0&take=1000`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 429) {
    const waits = [...res.headers].filter(([name]) => name.startsWith('retry-after'));
    waitUntil = Date.now() + 1000 * Math.max(60, ...waits.map(([, seconds]) => Number(seconds) || 0));
    return;
  }
  if (res.status === 401) expiresAt = 0; // logs in again in the next round
  if (!res.ok) return;

  for (const device of (await res.json()).data) {
    if (saved.get(device.dev_eui)?.created_at === device.created_at) continue; // nothing new
    saved.set(device.dev_eui, device);
  }
}

/** How long ago the device sent data, for your users to see. */
function minutesSinceData(devEui) {
  return Math.round((Date.now() - Date.parse(saved.get(devEui).created_at)) / 60_000);
}

async function run() {
  await round().catch((error) => console.error(error.message));
  if (!stopped) setTimeout(run, EVERY);
}
setTimeout(run, Math.random() * 60_000);
```

## If you answer questions with the MCP tools

The same rules apply at `/v1/mcp`. The tools only read:

- `get_latest_readings`: the current values of all devices and how old they are. Start here.
- `get_device_readings`: the history of one device.
- `list_active_alarms`: the alarms that are on now.
- `list_devices` and `get_device`: names, locations and other details.

Call a tool when your user asks something, and use the answer again for the next 10 minutes. Do not call tools again and again to wait for a new reading. For a program that runs all the time, use the plan above, not the MCP tools.

## Check yourself before you finish

- [ ] One timer per account, 10 minutes or longer.
- [ ] One call for all devices, with `take`.
- [ ] Compares `created_at` with the last one, and does nothing when it is the same.
- [ ] Shows how old the data is, and does not ask more often when a device is offline.
- [ ] Opening a page does not call the API when the saved data is fresh.
- [ ] Logs in again only when the token has expired.
- [ ] Waits after a `429`.
