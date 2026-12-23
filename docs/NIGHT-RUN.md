# The unattended night run

One real shift, started and then left alone. Nobody touched the machine between the pull-the-plug
test at 21:31 and the end of the shift at 05:10.

| | |
|---|---|
| Window | 2026-12-22 21:10 → 2026-12-23 05:10 IST (15:40Z → 23:40Z) |
| Unattended | **8.0 hours** (required: 6) |
| Heartbeats | 95, one every 5 minutes; **longest gap 6.6 min** |
| Pull requests ready | **22** ([#11–#32](https://github.com/Jasjyot-Singh/night-crew-target/pulls?q=is%3Apr+label%3Anight-crew)), every one with tests passed, quality gate OK and 0 new issues |
| Gave up | 0 |
| Errors | 0 |
| Tirion calls | 22 (Claude subscription through Tirion's `claude_code` provider, not billed per call) |
| Pull-the-plug test | 21:31: the run process was killed mid-item; the supervisor restarted it after 30 s and Omega resumed `javascript-S6535--lib-response-js` at step 3/6 (fix) from its checkpoint |
| Log pushes | the crew committed its own logs to the [`night-run`](https://github.com/Jasjyot-Singh/night-crew/tree/night-run) branch every hour (00:31 … 05:10) |

## Raw evidence

- [`runs/night-shift/2026-12-22.jsonl`](../runs/night-shift/2026-12-22.jsonl): every event, one JSON line each
  (`shift_start`, 95 × `heartbeat`, 22 × `item_ready`, `restart_detected`, `resume`, `shift_end`, …)
- [`runs/night-shift/2026-12-22.log`](../runs/night-shift/2026-12-22.log): the same events, readable
- [`runs/night-shift/supervisor.log`](../runs/night-shift/supervisor.log): the supervisor's restart line
- [`reports/2026-12-23.md`](../reports/2026-12-23.md): the morning report the Reporter wrote at the end of the shift
- [`night-run` branch history](https://github.com/Jasjyot-Singh/night-crew/commits/night-run): the hourly pushes

## Check it yourself

```bash
# heartbeats and the longest gap between them
node -e 'const l=require("fs").readFileSync("runs/night-shift/2026-12-22.jsonl","utf8").split("\n").filter(Boolean).map(JSON.parse);
const h=l.filter(e=>e.event==="heartbeat").map(e=>Date.parse(e.ts));let g=0;for(let i=1;i<h.length;i++)g=Math.max(g,h[i]-h[i-1]);
console.log(h.length,"heartbeats, longest gap",(g/60000).toFixed(1),"min,",l.filter(e=>e.event==="item_ready").length,"PRs ready")'
```

## Afterwards

The run used a frozen copy of the code (`night-run` branch). Two fixes found while auditing that
night were built by Tirion the next day and are on `main`: a dynamic Trust Score (session 20) and
per-shift budgets (session 21: the budget counter had reset at local midnight in the middle of the
shift; the queue was already empty, so no extra pull requests were opened).
