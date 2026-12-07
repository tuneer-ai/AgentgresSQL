# Automate: when a row changes, do something

**You want** things to happen on their own: dispatch a new ride to the nearest driver, expire an unaccepted offer after 10 minutes, geocode an address when it's entered.

## Automations

When a row of an [entity](build-an-app.md) **enters** a state, call an action, now or after a delay, as the person whose change started it:

```sql
CREATE AUTOMATION dispatch ON ride INSERT MATCHING (status = 'requested')     -- INSERT | UPDATE | CHANGE
  DO claim_nearest_driver (lat = '$row.pickup_lat', lng = '$row.pickup_lng', ride_id = '$row.id')
  THEN assign_ride (id = '$row.id', driver = '$result.owner')
  DESCRIPTION 'Send each request to the nearest available driver';

CREATE AUTOMATION expire_unaccepted ON ride INSERT MATCHING (status = 'requested') AFTER 10 MINUTES
  DO expire_ride (id = '$row.id')
  DESCRIPTION 'Expire a request nobody accepted in 10 minutes';
```

- **Entering a state** means an insert that matches, or an update after which the row matches and before which it didn't.
- **Delays** (up to 7 days) pair with a guard on the action, so it does nothing if the row moved on (`expire_ride` updates only `when status = requested`).
- **As whom:** the automation runs as the person whose change started it, through the gate and row-level security, so it can only do what they could.
- `THEN` calls a second action with the first one's result (`$result.…`).
- `DISABLE AUTOMATION dispatch` pauses one; `ENABLE AUTOMATION dispatch` resumes it.

Executors run automations by default.

## Connectors: call outside APIs from apps

A connector is an HTTP, MCP or function tool that screens and automations may call, marked `app = true`:

```sql
CREATE TOOL geocode KIND http PARAMS (address text) DESCRIPTION 'Coordinates of an address'
  TARGET HTTP GET 'https://geo.example.com/search?q={{address}}' WITH (app);
```

Agents that build apps can make connectors too, but only to hosts an ADMIN allowed:

```sql
ALLOW HOST 'api.weather.example' WITH SECRETS (WEATHER_KEY) NOTE 'Forecasts';
```


## Why it works this way

- **"When a row enters a state"** (not "whenever it's touched") means an automation fires once, at the moment that matters, not on every small edit.
- **Automations act as the person whose change started them,** so they can never do more than that person could.
- **Delays with a guard** (only expire it if it's still waiting) are safe even if things changed in the meantime.
- **Outside APIs are limited to hosts an administrator allowed,** so an agent building an app can't quietly send data somewhere new.

See also: [Apps reference](../apps.md#automations).
