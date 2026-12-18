# Build notes / grounding
- Kit params (competition.yaml): capital 10 SOL, max 5 positions, buy cap
  100bps of real reserve per batch, 16 orders/batch, latency 2 slots,
  fees 95+30bps/side, tx 0.000105 SOL, failed-tx 200bps. Guardrails:
  >=20 mints with >=0.01 SOL round trips, max drawdown <=50%.
  Tie-break is earlier receipt, not size.
- Dev dataset: 128,058 events, 1,222 mints, 24h (2026-11-02), 1/16 sample.
  Only 358 mints reached 10 SOL real reserve, 106 reached 30, 35 completed.
- Offline snapshot study on dev data: plain momentum (mom150 +18%) continues
  poorly (median forward return negative); extreme momentum (>=+50%/150
  slots) plus creator-not-sold and a shallow pullback from peak was the only
  bucket with clearly positive path-exit returns (small n, ~10-30).
  Creator-sold coins underperform by ~5pp over 150 slots. Age <50 slots
  (dev-dump zone) median -16% over 150 slots: avoided.
- Simulator is an approximation (fills vs post-event reserves at slot+2);
  used for relative comparison across 4x6h windows, not as a forecast.
- v1 (plain momentum +18%, tight TP/SL) sim: -5.52 SOL over 4x6h windows.
- v2 (cascade >=+60%/150 slots entered on 4-24% pullback, creator-held,
  wide trailing exit, 0.03 SOL guardrail fillers): +3.82 SOL over the same
  4 windows (per window +0.30/-0.15/+1.69/+1.98), round trips 24-27/window,
  max drawdown 6.5-13.4%. 3h-offset windows also net positive (+2.73 incl.
  a truncated final window). PnL is top-3-coin concentrated, as expected
  on this venue; treat as variance-seeking, not a forecast.
- Sensitivity: stopLoss 0.15 -> -3.58 (shaken out); momMin 0.35 -> +0.22;
  momMin 0.5-0.75 all positive. Final params sit mid-region, not argmax.
