# Keeper deployment

The lottery keeper (`scripts/lottery-keeper.ts`) must run 24/7 under a supervisor so the
death → finalize → claim flow never stalls. It:

- calls `finalizeLottery()` when a token's randomness seed is ready,
- calls `forceFinalize()` if the seed never arrives within the 1h timeout,
- (opt-in) calls `requestDeath()` for expired tokens,
- serves a health endpoint and warns when its wallet runs low.

Pick **one** supervisor:

## Option A — systemd
```bash
sudo cp deploy/keeper.service /etc/systemd/system/clac-keeper.service
sudo mkdir -p /etc/clac
sudo cp deploy/keeper.env.example /etc/clac/keeper.env   # edit + chmod 600
sudo systemctl daemon-reload
sudo systemctl enable --now clac-keeper
journalctl -u clac-keeper -f
```

## Option B — PM2
```bash
cp deploy/keeper.env.example .env.keeper                 # edit + chmod 600
pm2 start deploy/ecosystem.config.js
pm2 save && pm2 startup
pm2 logs clac-keeper
```

## Health & alerting (REQUIRED)

The keeper serves `GET /health` on `KEEPER_HEALTH_PORT` (default 8787):

```bash
curl -s localhost:8787/health | jq
# 200 + {"ok":true,...} when healthy
# 503 + {"ok":false,...} when the loop is stale, a tick errored, or balance is low
```

Point an uptime monitor (UptimeRobot, Grafana, k8s liveness probe, …) at it and **page on
503 or no-response**. Also alert on the log line `LOW BALANCE` / the JSON field
`balanceLow:true` — a drained keeper silently stops triggering deaths.

k8s liveness example:
```yaml
livenessProbe:
  httpGet: { path: /health, port: 8787 }
  initialDelaySeconds: 20
  periodSeconds: 30
  failureThreshold: 3
```

## Funding

Each death costs ≈0.77 MON (Pyth fee) + gas. Keep the keeper wallet funded above
`KEEPER_MIN_BALANCE_MON` and wire an auto-top-up or a balance alert.
