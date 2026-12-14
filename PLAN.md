# Grade Runner — Project Plan

> An ultra-marathon pacing web app. Upload a course GPX, get a sustainable
> grade-adjusted pacing plan (splits + finish time) constrained by your aerobic
> ceiling **and** your fuel/energy balance. Plus an analysis mode that replays a
> real run's energy balance and flags bonk risk.

**Status:** Design complete, not yet implemented. This doc is self-contained —
you can resume the build from scratch on any machine using only this file. (All
equations were extracted from the Minetti 2002 paper; you do **not** need the PDF
to continue.)

**Name:** Grade Runner (chosen). **Delivery:** Vite + React + TypeScript,
containerized with Docker so it runs with no local dependency setup.

---

## 1. Vision / requirements

From the user:

1. Browser app to find pacing for ultra marathons given a GPX file.
2. Use Minetti et al. 2002 energy-cost data for uphill/downhill running.
3. Find the **sustainable grade-adjusted pace** given calorie intake per hour and
   energy used when running.
4. Let the user input **LT1, LT2, and fat oxidation at different paces**; use these
   to find the sustainable pace.
5. Must be useful **without** that data — make sensible default assumptions.
6. **Analysis mode**: input the GPX of an actual run and see the energy balance
   during the race.
7. Cool name (→ "Grade Runner").
8. There should be some grade (or speed) at which we switch from running to
   walking — research-backed (see §6).

---

## 2. The science (extracted from Minetti et al. 2002, J Appl Physiol 93:1039–1046)

Gradient `i` is dimensionless = rise / horizontal-run (e.g. 0.10 = 10% grade).

**Energy cost of running** per unit distance (J·kg⁻¹·m⁻¹), valid −0.45 ≤ i ≤ 0.45:

```
Cr(i) = 155.4·i⁵ − 30.4·i⁴ − 43.3·i³ + 46.3·i² + 19.5·i + 3.6     (R² = 0.999)
```
- `Cr(0) = 3.6` (flat). Minimum ≈ 1.7–1.8 around **i ≈ −0.10 to −0.20** (gentle
  downhill is genuinely cheapest — this is correct, not a bug).

**Energy cost of walking** (J·kg⁻¹·m⁻¹):

```
Cw(i) = 280.5·i⁵ − 58.7·i⁴ − 76.8·i³ + 51.9·i² + 19.6·i + 2.5     (R² = 0.999)
```
- `Cw(0) = 2.5`. Note Cw < Cr per-meter at almost all gradients, but walking is
  **speed-limited** (~2 m/s max) — that's what makes the walk/run choice non-trivial.

**Max sustainable speed at gradient i:** `v_i = Ė_submax / Cr(i)`
where `Ė_submax` = sustainable **net** metabolic power (W/kg).

**Sustainable fraction of aerobic power vs event duration** (Saltin):
`fract = (940 − t_min) / 1000`. ⚠️ Goes negative past ~15.6 h — **replace** for
ultras (see §5, P0 fix).

**Altitude correction** (Cerretelli), fraction of VO₂max available at altitude `alt` (m):
`fract_altitude = 1 − 11.7e-9·alt² − 4.01e-6·alt`
(≈0.94 at 2000 m, ≈0.80 at 4000 m). Apply **per-segment** using each point's elevation.

**O₂ energy equivalent:** ~20.9 kJ per L O₂ (RER 0.96). Note this is the carb value;
fat ≈ 19.6 kJ/L (see §5, P1). 1 MET ≈ 3.5 ml O₂·kg⁻¹·min⁻¹ ≈ 1.22 W/kg.

---

## 3. Tech stack & architecture

- **Vite + React + TypeScript** SPA. All computation client-side (no backend).
- **Charts:** Recharts (downsample rendered series to ~800 pts; keep full-res data
  for math). Consider uPlot if perf becomes an issue on big GPX files.
- **GPX parsing:** parse XML directly (`DOMParser`) or `@tmcw/togeojson`; extract
  lat/lon/ele/time.
- **State:** local component state / lightweight store (Zustand if it grows).
  Persist inputs to `localStorage`. No accounts.
- **Docker:** multi-stage build (node → build static bundle; nginx to serve).
  `docker compose up` → app on `localhost:8080`. Works offline once built.

### Proposed file structure
```
grade-runner/
  src/
    model/
      minetti.ts      # Cr(i), Cw(i); clamp ±0.45 + linear vertical-cost extrapolation beyond
      energetics.ts   # net↔gross, VO2↔power, Joule bookkeeping, unit constants
      substrate.ts    # logistic carb-fraction fC(x), fat ceiling, glycogen/gut simulation
      ceiling.ts      # duration→fraction curve, LT2 cap, altitude, optional durability drift
      solver.ts       # walk/run mode choice, forward simulation, bisection on effort θ
    gpx/
      pipeline.ts     # parse → smooth ele (distance window) → resample fixed 3D distance → gradient window → pause detect
    ui/               # upload, profile chart, pace/HR/fuel charts, inputs panel, mode toggle
    App.tsx
  Dockerfile
  docker-compose.yml
  nginx.conf
```

---

## 4. The two modes

### Planning mode
1. Upload **course** GPX → pipeline (parse, smooth elevation, resample to fixed
   distance, compute windowed gradient, clamp to ±0.45).
2. Solve for the sustainable plan (see §5): choose a single effort knob `θ`,
   forward-simulate the whole course, bisect θ to the largest value that keeps
   glycogen above reserve everywhere and power ≤ ceiling.
3. Output: per-segment pace & mode (run/walk), cumulative time, predicted finish,
   split table, elevation profile with pace overlay, fuel/glycogen curve, and the
   distance/time where a bonk would occur if under-fueled.

### Analysis mode
1. Upload GPX of an **actual run** (needs timestamps).
2. Reconstruct per-segment speed → metabolic power → carb/fat split → glycogen
   depletion given the user's fueling.
3. Output: energy-balance timeline (glycogen remaining, cumulative carb deficit,
   fat vs carb contribution), moving vs elapsed time, and a bonk flag with the
   point it happened / would have happened.
4. Handle pauses (auto-detect low speed / time gaps → resting metabolism, excluded
   from moving pace but counted in elapsed time and fuel absorption).

---

## 5. Physiological model — final design (with corrections)

The core structural decision from model review: **don't algebraically "intersect"
the aerobic and fuel constraints — simulate, then bisect.** Aerobic limit is an
instantaneous power cap; fuel is a cumulative reservoir with a flow limit, so it
must hold at *every* instant, not just at the finish.

**Solver:**
1. One scalar effort knob `θ` = target fraction of the (grade- & altitude-varying)
   aerobic ceiling. `P_target(seg) = θ · P_ceiling(seg)`.
2. Forward-simulate the course at θ: speed → power → carb/fat split → deplete
   glycogen (with gut inflow) → accumulate time.
3. Feasible iff power ≤ ceiling everywhere (guaranteed if θ ≤ 1) **and**
   glycogen(t) ≥ reserve for all t.
4. **Bisect on θ** for the largest feasible value → that's the plan. This auto-resolves
   the duration↔pace↔fraction↔glycogen coupling that no closed-form intersection can.

**P0 corrections (must-do):**
- **Net vs gross consistency.** Minetti Cr is *net* (rest subtracted). VO₂max ceiling
  is *gross*. Add resting metabolism `P_rest ≈ 1.2 W/kg`; use gross everywhere:
  `P_gross = Cr(i)·v + P_rest`; ceiling `P_ceiling = fract · VO2max · 20.9/60` (W/kg, gross).
- **Replace Saltin fraction** (goes negative for long ultras) with bounded decay:
  `fract(t) = f_inf + (f0 − f_inf)·exp(−t/τ)`, defaults `f0 = 0.94`, `f_inf ≈ 0.38`,
  `τ ≈ 250 min`. Always cap by LT2. Let the user calibrate to one recent race.
- **Fuel = reservoir + flow limit, in grams.** Track glycogen forward:
  `dGly/dt = carb_in_ox − carb_demand`, floored at reserve (0 by default --
  restructure session: not user-editable, see §7). Exogenous carb is
  `carb_in_ox = intake_g_per_h` directly -- **no gut-absorption cap is
  modeled** (restructure session removed the earlier `min(intake, gut_max)`
  version); the UI instead tells the user what's realistic (~60 g/h
  glucose-only, up to ~90 g/h glucose+fructose) so planning far above that
  doesn't silently overstate how much carb is actually usable.
  Bonk = glycogen hits reserve → sustainable power collapses to `fat_ceiling + exogenous_carb`.

**Fat oxidation — energy-conserving default (P1).** Model the substrate split as a
**carbohydrate energy fraction** (conserves energy by construction), then apply an
absolute fat-rate ceiling on top. With `x = %VO2max`:
```
fC(x) = 1 / (1 + exp(−k·(x − x0)))
```
Anchored to thresholds (defaults LT1 = 0.65, LT2 = 0.85 of VO₂max):
- `x0 = LT1` (so fC(LT1) = 0.5)
- `k = ln(9) / (LT2 − LT1) ≈ 11`  (so fC(LT2) ≈ 0.9)

Then `carb_rate = fC(x)·P_gross`, `fat_rate = (1−fC(x))·P_gross`, subject to
`fat_rate ≤ FO_peak·37.7 kJ/g` (default `FO_peak ≈ 0.55 g/min`, elites ~1.0). If fat
is capped, the shortfall is forced onto carbs — this is the mechanism that makes hard
efforts glycogen-expensive and drives the bonk.
- **User fat-ox data:** convert each (intensity, g/min) point to an energy fraction;
  ≥3 pts → fit `(x0,k)` or monotone PCHIP on fC; 1–2 pts → shift/scale the default logistic.

**Other P1/P2 corrections:**
- **Beyond ±0.45**, don't extrapolate the polynomial (it explodes) — clamp `i`, then
  add a linear vertical-cost term ≈ `9.81/0.25 ≈ 39 J/kg per vertical m` for climbing
  so steep pitches degrade gracefully instead of flat-lining.
- **Distance convention:** gradient uses horizontal (haversine) run; cost/speed/splits
  use **along-slope 3D distance** `run·√(1+i²)` (matches Minetti's belt distance). Pick once, be consistent.
- **Energy bookkeeping in Joules**, partition into carb-J / fat-J, convert with
  16.7 kJ/g (carb), 37.7 kJ/g (fat). (Avoids the ~4–7% O₂-equivalent inconsistency.)
- **Altitude per-segment** (Cerretelli on each point's elevation), not once globally.
- **Analysis-mode speed:** smooth speed on the same distance grid as elevation; detect
  stops (speed < ~0.5 m/s or time gaps) → resting power, no phantom movement.
- **Optional durability drift** (biggest ultra-specific effect missing otherwise):
  `Ė_sus(t) = Ė_sus·(1 − d·hours)`, off by default.

**GPX pipeline:** distance-based elevation smoothing (rolling median over a real
meters window) on the raw points *first*, then resample to fixed 3D spacing;
gradient = rise over a ~20–50 m window on the (already-smoothed) resampled grid
(never point-to-point — that's pure noise). Smoothing before resampling, not after,
matters: smoothing an already-resampled (lossily interpolated) series can't recover
detail the resample step threw away, and — the actual bug found in testing —
converting a meters window to a resampled-grid point-count radius and flooring at 1
point collapses to the *same* radius for any window smaller than ~3x the segment
length, silently making "smoothing window" a no-op across most of its practical
range while segment length ends up secretly controlling the real smoothing extent
instead. Smooth on the raw points with a genuine distance window and this doesn't
happen — the two controls stay independent regardless of point density. Report total
gain *after* smoothing; let the user calibrate smoothing/scale to a known course
vertical. Missing elevation → warn / flat-course fallback. Missing timestamps →
planning only.

**On "are we losing real information to filtering" (investigated, see also the
in-app "Course processing debug" toggle):** measured on two real recorded ultras.
Total elevation gain has no single "true" value on rough natural terrain — it climbs
roughly continuously as resolution increases with no clear noise-floor plateau in the
tested range (this is the coastline paradox: real terrain has genuine roughness at
many scales, and gain is scale-divergent by nature). But **what the model actually
uses is not gain** — `solver.ts`/`analysis.ts` consume the per-segment gradient and
`distance3D`, never `totalElevationGain`. Measuring the thing that actually drives
predictions (∫ cost(gradient)·distance, a proxy for total metabolic work) shows it's
comparatively *stable*: at a fixed, adequately-smoothed segment length, varying
`smoothingWindowM` from 10m to 300m moved the work integral only ~1.2% even though
displayed gain moved ~26%. That stability requires *adequate* smoothing, though — at
`smoothingWindowM` near 0 combined with a very fine `segmentLengthM` (chasing "less
filtering, more real detail"), gradient noise gets amplified (small elevation noise
divided by a short segment span → large spurious gradient) and Minetti's convexity
turns that into real inflation of predicted work — this is the actual bonk
sensitivity a user will hit, not the gain number moving.

**Distance is the other axis, and it's not scale-divergent the same way.** It
shrinks in a straight line as `segmentLengthM` grows, because longer resample
segments cut corners on turns/switchbacks — a real geometric effect (not noise), and
distance enters the model linearly (`time = distance / speed` every segment). On a
real 80km course, segment length 20→100m moved distance ~4.6% and predicted finish
time ~7%, *even at the same, adequate smoothing window* — this is the more
consequential number to watch, not gain. Practical takeaway: the two controls
protect different things — smoothing protects the gradient/cost calculation,
segment length protects distance fidelity — so there's no forced tradeoff between
them. A finer segment length (e.g. 20-25m) paired with an adequately large smoothing
window (not near 0) gets closer to true distance *and* keeps the cost calculation
stable; only pushing smoothing down near 0 is what actually risks bad predictions.

**Update: defaults re-tuned from 50m/150m to 25m/20m**, after a user asked "why does
it need to be as high as 50/150" and the honest answer, checked properly, was that it
didn't. Two things changed the picture from the original research above:

1. **The 150m smoothing default was never itself tuned for accuracy** — its own doc
   comment says it was chosen to behavior-preserve a fresh install's default course
   at the moment smoothing changed from a (buggy) point-count radius to a real
   distance window, not derived from any noise measurement.
2. **Measuring the actual raw elevation noise** (point-to-point `|eleDelta|` on raw,
   unresampled GPX points) across the OTC 55 2024 course plus 9 other cached
   activities spanning different dates/likely different devices: median 0.0-0.4m,
   p90 0.2-1.0m, consistently — small and consistent enough to indicate Strava's API
   serves DEM-corrected elevation, not raw noisy GPS/barometric altitude. Checked
   that fine smoothing wasn't just missing isolated noise spikes too: the course's
   own max-grade segment (a genuine -49% pitch) builds up as a smooth multi-segment
   ramp at every window from 10m to 150m, not an isolated spike — real noise would
   look like a lone outlier, not a sustained ramp.

Given that noise floor, re-ran the smoothing sweep at finer granularity
(segmentLengthM=50 fixed): work integral is flat to within ~0.1% from 5-20m
smoothing (212,805 → 213,004 J/kg), only starting to erode past ~30m (212,826) and
50m (212,390). 20m sits inside the flat, noise-suppression-only zone; the old 150m
default was ~7.5x past where any accuracy benefit stops.

Segment length doesn't have an equivalent flat zone — pushed it down to 2m on the
same course and distance kept climbing smoothly with no plateau (56.05km at 20m →
57.13km at 2m), the same coastline-paradox behavior as raw elevation gain. So there's
no data-driven optimum for segment length, only a soft floor: below the GPS's own
point spacing/positional accuracy (median ~2-14m raw spacing across the courses
checked, varying with recording rate and pace), finer segments stop resolving real
switchback corners and start resolving GPS position jitter instead. Landed on 25m —
this session's own re-confirmation of the 20-25m figure already suggested (but never
applied to the shipped default) in the original research above.

Both new defaults live in `gpx/pipeline.ts`'s `DEFAULT_SEGMENT_LENGTH_M`/
`DEFAULT_SMOOTHING_WINDOW_M` and `ui/formInputs.ts`'s `DEFAULT_FORM_INPUTS` (kept in
sync manually — see each file's own doc comment for this same reasoning). Existing
users' saved settings are untouched (these are just the fresh-install defaults);
anyone who wants the new values on a course they've already tuned needs to change
the Course processing fields themselves.

---

## 6. Walk ⇄ run transition — research + recommendation

The user specifically asked for literature. Findings:

- **Minetti, Ardigò & Saibene 1994**, *The transition between walking and running in
  humans: metabolic and mechanical aspects at different gradients*, Acta Physiol Scand
  150:315–323 (this is ref 21 in our 2002 paper). They measured, at each gradient, both
  the **metabolically-equivalent speed** Sm (where Cw = Cr) and the **spontaneous
  transition speed** Ss. Both **decrease as gradient increases**, and people
  spontaneously switch ~0.5–0.9 km/h *below* the metabolic-equivalence speed.
- **Level walk↔run transition ≈ 2.0 m/s (~7.2–7.6 km/h).** A gradient study
  (±5%, PMC4575035) found the energetically-optimal transition speed is ~7.5 km/h and
  barely changes over ±5% (downhill slightly faster). So near-flat, ~2 m/s is a solid anchor.
- **Practical trail heuristic:** most runners should walk once grade exceeds
  **~15–20%** (≈15° ≈ 27% for the steepest estimates); at +20–30% walking is more
  economical than running for nearly everyone; elites hold running a bit steeper.

**Recommendation (implement this — no magic grade constant):** let the transition
*emerge* from a walking-speed cap, which reproduces the literature:
```
v_run(i)  = min( P_net / Cr(i), v_descent_max(i) )   # v_descent_max = ∞ above i ≈ -0.10
v_walk(i) = min( v_walk_max , P_net / Cw(i) )        # v_walk_max ≈ 2.0 m/s
mode      = argmax(v_run, v_walk)                     # faster mode at equal power wins
```
On the flat, `v_run ≫ 2` → run. As grade steepens, `v_run` collapses below walking
speed and Cw < Cr → walk. The crossover falls out at ~15–25% grade (fitness-dependent
via P_net and `v_walk_max`), matching the studies. Expose `v_walk_max` and a
"force walk above X% grade" override as user settings.

**Descent speed cap (implemented, `model/minetti.ts` `maxDescentSpeedMs`):** Minetti's
data is metabolic cost measured on a smooth, motor-driven treadmill at an *imposed*
speed — it says nothing about whether a real trail runner can safely control their
body at the speed their aerobic budget alone would allow on a real descent. Without a
separate limit, `v_run(i) = P_net / Cr(i)` blows up right at Cr(i)'s minimum
(i ≈ −0.10 to −0.20): a large-but-plausible power budget divided by ~1.8 J/kg/m
implies sub-2:30/km paces on ordinary trail descents, which no one actually runs.
`v_descent_max(i)` is an independent, non-metabolic ceiling (braking/eccentric
control, footing, technical terrain — this *is* the "descent-fatigue penalty...
not captured by Minetti" flagged above) that only engages below i ≈ −0.10, so mild
downhill and everything else is untouched. It's a speed limit, not an added energy
cost, so it doesn't distort glycogen/fat-burn accounting (including Analysis mode,
which uses actual recorded speed and never calls this function at all). Roughly
calibrated against one recorded 55 km trail ultra's actual GPS pace vs. grade — real
signal, but a single noisy data point, not a validated constant like Minetti's own
curve. Not yet exposed as a user setting (see §7); a strong technical descender and a
cautious one likely warrant different values.

**Real-data check (2026-07-23): should walk-forcing be added? No —
it already exists and isn't needed; the real, actionable finding is that
`maxDescentSpeedMs` is measurably too conservative for this athlete.**
Prompted by a direct question ("find grades where the athlete always
walks and force Minetti walk cost there"). `forceWalkAboveGrade` already
exists (`solver.ts`, wired into `FormInputs`/`InputsPanel.tsx`, default
off) as exactly the manual override this section already recommended; the
real question was whether the *emergent*, un-forced choice already
reproduces this athlete's real gait transition, making a forced override
unnecessary. `scripts/testGaitChoiceEmergence.ts` (new; no network calls,
reads `.strava-cache/` directly) runs three independent checks — an
earlier version tried converting device power into a "predicted mode" via
the Minetti cost curves and comparing it to actual gait, but that
agreement number turned out to be near-tautological (the power→speed
conversion was calibrated using the flat-ground running relationship,
which makes "predicted mode" collapse to nearly the same speed threshold
used to define "actual mode" — measuring calibration transfer, not gait
validity). Dropped in favor of three checks that don't share that flaw:

- **(A) Ground truth, no model at all:** real walk% by grade, straight
  from GPS speed, across 65,476 segments from 250 activities. Answers the
  literal question directly: walk% rises gradually from 9% (0-5% grade)
  to 21%/45%/69% at 5/10/15%, crossing into "consistently walks" (85%+)
  at **+20% grade and beyond**, staying in the 85-96% range all the way to
  +55% (small dip to 69-71% at +60-65%, but n=13/7 there, likely noise).
  No sharp cliff — a gradual transition, exactly the shape §6's
  literature review predicted rather than a single hard threshold.
- **(B) Analytical, no device power or real data at all:** at
  representative sustainable net-power levels (6-18 W/kg), the grade
  where `solver.ts`'s own `argmax(v_run, v_walk)` formula switches to
  walk, computed directly from `costOfRunning`/`costOfWalking`. Crossover
  ranges from -3% (at 6 W/kg) up to +20% (at 18 W/kg) — bracketing almost
  exactly the same 5-30% zone where (A) shows the real gradual transition
  happening. A model that already produces a walk crossover in the same
  grade range this athlete actually transitions in, across the plausible
  range of efforts they'd actually run at, is doing its job — there's no
  gap here for a forced override to fix.
- **Conclusion: no evidence supports adding walk-forcing on climbs.** The
  existing emergent mechanism, with no override at all, already produces a
  climbing transition in the right place. (A) is real ground truth
  independent of any model; (B) is pure arithmetic independent of any real
  data — neither depends on the device-power conversion that undermined
  the first attempt, and both point the same way.

- **(C) Real, power-independent, and the actual finding worth acting
  on:** for segments where the athlete was actually *running* downhill
  (speed > walkMaxMs), compare their real GPS speed against
  `maxDescentSpeedMs(grade)` directly — no power, no calibration, just
  recorded pace vs. the model's own speed cap. Real median running speed
  **exceeds the cap at every descent grade checked**, and by a growing
  margin as descents steepen: 9% over at -15% (n=1020), 18-22% over at
  -20% to -25% (n=111-315), 34-88% over at -30% to -40% (n=7-39, thinner
  but consistent in direction). `maxDescentSpeedMs` was always flagged as
  "roughly calibrated against one recorded 55km trail ultra... a single
  noisy data point, not a validated constant" (above) — this is the first
  real check against that flag, and it says the cap is too conservative
  for *this* athlete specifically, likely because it was calibrated on a
  more technical course than their descents typically are. **This is the
  actionable follow-up from this exercise — not walk-forcing, which isn't
  needed, but recalibrating (or exposing as a real per-athlete setting,
  per §7's existing note) `maxDescentSpeedMs` itself.** Not changed yet;
  flagged here as a scoped, well-evidenced next step, distinct from
  Plan B.

---

## 7. User-editable parameters & zero-input defaults

| Param | Default | Notes |
|---|---|---|
| Body mass | 70 kg | Settings |
| VO₂max | 50 ml/kg/min | Settings; or infer from a recent race |
| LT1 / LT2 (%VO₂max) | 0.65 / 0.85 | Settings; anchors fat curve + ceiling cap. Advanced: enter as pace + pulse instead (heart rate is reference-only, not fed into any calculation) |
| Duration→fraction curve | f0 0.94, f_inf 0.38, τ 250 min | Settings; found automatically from a Strava backfill+fit once it clears its own quality bar, or left at these defaults otherwise. Advanced: override manually |
| Carb intake | 60 g/h | Course page (per-race, not an athlete constant) |
| Glycogen store | 7.5 g/kg ⇒ ~525 g at 70kg | Course page, entered as g/kg (not a raw gram total) -- carb-loading or a fasted/depleted start are real per-race reasons to change this |
| FO_peak (fat rate ceiling) | 0.55 g/min | ~1.0 for elites |
| Resting metabolism | 1.2 W/kg | net→gross bridge |
| Walk max speed / force-walk grade | 2.0 m/s / off | Settings |
| Smoothing window / segment length | 20 m / 25 m | Course page; see §5 GPX pipeline note re: why not 150/50 |
| Altitude adjustment | on | Cerretelli per-segment |
| Durability drift | off | Settings; decay Ė_sus over hours |

**Removed as user-editable (PLAN.md restructure session):**
- **Gut oxidation max.** The model now assumes all planned carb intake is
  absorbed and oxidized -- it doesn't enforce an absorption ceiling itself.
  The UI instead tells the user what's realistic (~60 g/h glucose-only, up
  to ~90 g/h glucose+fructose mixes) so they don't plan for more than a
  real gut can handle. Simpler than modeling two numbers (intake, gut cap)
  when the practical guidance is a single sensible ceiling on intake itself.
- **Glycogen reserve floor.** Defaults to 0 (kept as an overridable
  model-layer param purely for tests to exercise the floor mechanism, not
  exposed anywhere in the UI). Unlike glycogen store, there's no real way
  for an athlete to personally calibrate this -- it's a modeling floor
  (glycogen depletion is never literally complete; the liver keeps
  supplying some glucose), not a measured physiological constant, so it
  wasn't worth a dedicated input.

Everything above the fold works with zero physiology input; accuracy improves as the
user supplies LT1/LT2, fat-ox points, and a calibration race.

**UI structure (restructure session):** one-time athlete setup (mass,
VO2max, LT1/LT2, walk speed, pacing curve, Strava connect+backfill+fit)
lives in a gear-icon Settings modal, decoupled from the swipeable
Course/Results flow -- the main loop is upload a course, see the plan.
Fueling (intake, glycogen store) moved to the Course page since it's
genuinely per-race, not an athlete constant. A true mmol/L lactate-profile
+ threshold-detection input tier (beyond LT1/LT2-by-pace) was scoped and
explicitly deferred as a separate future item -- a real one needs genuine
new exercise-science logic (e.g. modified-Dmax or fixed-4mmol detection),
not reuse of anything already in the app.

---

## 8. Build steps (suggested order)

1. Scaffold Vite + React + TS. Add Recharts.
2. `model/minetti.ts` + unit tests (check Cr(0)=3.6, Cw(0)=2.5, min near −0.1..−0.2,
   clamp/extrapolation beyond ±0.45).
3. `gpx/pipeline.ts`: parse → resample → smooth → windowed gradient → pause detect.
   Test with a real GPX; verify total gain is sane after smoothing.
4. `model/energetics.ts`, `substrate.ts`, `ceiling.ts` (+ tests for net/gross, fuel
   conservation, fraction curve staying positive).
5. `model/solver.ts`: walk/run choice, forward sim, bisection. Sanity-check finish
   times against a known race.
6. UI: upload, elevation profile, inputs panel, mode toggle, split table, fuel chart.
7. Analysis mode reconstruction + energy-balance timeline.
8. Dockerfile + docker-compose + nginx; verify `docker compose up` serves the built app.

## 9. Verification

- Unit tests for all `model/*` pure functions (Vitest).
- Cr(0)=3.6, Cw(0)=2.5; Cr minimum near i≈−0.1..−0.2; energy conservation
  (carb-J + fat-J = total-J each step); glycogen never negative; fraction curve
  stays in (0,1] for 24 h+.
- End-to-end: load a real ultra GPX, produce a plan, eyeball splits/finish against a
  known result; toggle analysis mode on a run with timestamps and confirm the
  bonk/energy-balance curve is plausible.
- `docker compose up` → open `localhost:8080`, upload GPX, see a plan. Works offline.

---

## 10. How to resume on another PC

You only need this file — all equations and the model are captured above.

1. Copy this `PLAN.md` (and optionally the Minetti PDF) to the new machine.
2. Point Claude Code at it: "Read PLAN.md and start building Grade Runner from
   §8 build steps." Begin with the Vite scaffold + `model/minetti.ts` + tests.
3. Open decisions already made: name = **Grade Runner**; stack = Vite+React+TS,
   Dockerized; model = simulate-and-bisect (§5); walk/run = emergent speed-cap (§6).

---

## 11. Future work: multi-run athlete calibration ("digital twin")

**Goal** (user request): use several of the athlete's *past* GPX recordings —
plus optionally their fat/carb-ox curve — to calibrate the athlete model itself
(VO2max/LT2, the pacing-fade curve, the fat-ox curve), rather than relying on
manually-entered guesses, so a *new* course's plan is built from evidence, not
just defaults. Not yet implemented; this section is the design starting point.

### Why one race isn't enough (recap, ties to §5 pacingFit.ts)

The tau-fit already built (`pacingFit.ts`, Analysis page) hit this directly:
f0 lives inside the LT2-capped plateau and is masked once decay starts; fInf is
an asymptote a single several-hour race never reaches; tau is the one thing a
race of comparable duration actually pins. **Multiple races of genuinely
different durations is what breaks that confound** — a short race constrains
f0, a long one constrains fInf, and tau falls out of the shape connecting
them. This is the main reason a multi-run calibration is worth more than
"just fit harder on one race": it's not more data of the same kind, it's data
that resolves what one race structurally can't.

### Heart rate: what it can and can't do here (researched this session)

Three standard zone models, in increasing physiological fidelity and required
input:
- **%HRmax** — simplest (just a max HR), but a 220-age estimate is not
  accurate enough to anchor zones on, and individual max HR varies widely at
  the same fitness level.
- **%HRR (Karvonen)** — `zone = HRrest + %×(HRmax − HRrest)`. Documented as a
  solid middle ground over %HRmax without needing lab testing; still needs a
  real (not estimated) max HR and a resting HR.
- **%LTHR (threshold-anchored)** — zones as a fraction of lactate/threshold
  HR. Most consistent with how this app already thinks (LT1/LT2 as fractions
  of VO2max) since it's anchored to a *threshold*, not an estimated ceiling.
  Modern watches can auto-detect LTHR without a lab test, but validation
  studies put smartwatch LTHR at ~65% "success rate" vs. lab testing, ~11bpm
  mean error — usable, not precise.

  Sources: [Garmin HR zones explained](https://www.shoulditrain.com/blog/garmin-heart-rate-zones-explained), [%LTHR zones](https://chrismooreendurancecoaching.com/understanding-garmin-heart-rate-zones-part-3-lactate-threshold/), [smartwatch LTHR validity](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC12309276/)

**The important caveat, not just a footnote:** heart rate is *not* a stable
proxy for %VO2max over ultra durations. "Cardiac drift" — HR climbing at
constant true output, driven by rising core temperature, dehydration, and
reduced stroke volume, not increased metabolic intensity — is well
documented: 10–15bpm drift is typical on a long aerobic effort, 20–30bpm in
heat/dehydration, with onset around 25km into a marathon-length effort. Source:
[cardiac drift / decoupling research](https://www.frontiersin.org/journals/sports-and-active-living/articles/10.3389/fspor.2025.1571498/full).

This is *the same trap* the tau-fit's advisor caveat already covers for
power/pace (a negative split and a slower fade produce the same trace) —
except for HR, the confound is worse: an upward HR trend at steady pace could
mean rising effort, or could mean nothing metabolic at all, just heat. Naively
feeding raw HR into the substrate/ceiling model as if it were %VO2max would
import this confound directly into the fitted curve. **Recommendation: use HR
mainly to build a per-athlete HR↔power/pace relationship from races that have
both (e.g. Ecotrail, which has power+HR together), fit predominantly from the
first ~60-70% of race duration where drift is smallest, and treat HR-only
races as a lower-confidence input than power- or pace-anchored ones** — not
as a direct substitute for the existing %VO2max intensity axis.

### Proposed staged architecture

1. **A run library — built.** `src/storage/runLibrary.ts` stores raw parsed
   `GpxPoint[]` + a name/timestamp per run in IndexedDB (not a derived
   summary, so nothing to migrate when the model changes — pipeline/analysis
   just re-run on demand). UI lives on the Athlete page
   (`src/ui/RunLibraryPanel.tsx`): add/name/delete runs, select a subset,
   see each one's distance/duration.
2. **Pooled tau-only ceiling fit — built.** `fitTauAcrossRaces` in
   `pacingFit.ts` extends the single-race tau search across several
   selected runs at once: each race's own within-race slope is computed
   separately and the search minimizes the *sum of squared per-race
   slopes*, not one regression over concatenated points (races run on
   different days at different average efforts, so a pooled regression
   would mostly reflect cross-race effort differences, not fatigue shape).
   The search range still scales from the shortest/longest selected
   race's own duration, not a flat constant.

   The original plan here was a joint 3D (f0, fInf, tau) search, reasoned to
   be identifiable once races span different durations. An advisor review
   caught two problems before that got built: (a) the within-race-slope
   objective is scale-invariant — a flat ceiling (`fInf = f0 = c`) zeroes
   every race's slope for *any* c, so the sustained level `c` (which is what
   actually drives Planning's finish-time predictions) is a free direction
   under this loss; fitting f0/fInf needs an added level-anchor term (e.g.
   the LT2-capped plateau at the very start of a race). (b) it needs races
   that actually span a wide duration range (roughly 2×+) to separate f0
   from fInf — the two real races used to validate this stage were both
   ~7-8.5h, so on real data today there'd be no signal for the extra two
   parameters anyway, just extra degenerate directions.

   **(a) is now resolved — `fitFInfAndTauAcrossRaces` (also in
   `pacingFit.ts`) jointly fits (fInf, tau), built after re-deriving the
   actual source of the degeneracy rather than building the originally-
   imagined loss term.** The degeneracy specifically requires f0 *and* fInf
   to move *together* (ceilingPower is exactly linear in a joint rescaling
   of both) — holding f0 fixed (exactly as the tau-only fit already does,
   not a new restriction) and searching only (fInf, tau) breaks that
   specific unbounded direction, since scaling fInf alone no longer scales
   the whole curve by a matching constant. Verified with a throwaway
   synthetic-recovery test (deleted after use, same discipline as the
   VO2max estimator's invariance check) before writing any production code
   — races built to follow a known (f0=0.94, fInf=0.55, tau=300) ceiling
   exactly, fit with f0 held fixed:

   | Scenario | Recovered fInf (true 0.55) | Recovered tau (true 300) |
   |---|---|---|
   | Durations [60, 180, 360, 600, 900] min (wide spread) | 0.560 | 300 (exact) |
   | Durations [420, 450, 480, 510] min (clustered) | 0.530 | 340 |
   | Single 900min race only | 0.530 | 420 |

   No scenario ran away to a search boundary — confirms fixing f0 alone
   makes the *mechanism* well-posed; precision clearly degrades without
   duration diversity (matching (b) below) but gracefully, not
   catastrophically. `vo2MaxMlPerKgPerMin` is held fixed for the same
   reason f0 is (it's an equally-linear multiplier on the whole curve) —
   both are load-bearing constraints, not incidental defaults, now that
   fInf floats. The fInf search range is also bounded strictly below
   `lt2Fraction`: above it, `sustainableFraction`'s own cap makes any
   fInf ≥ lt2Fraction behave identically (flat at the cap), reopening a
   version of the same degeneracy in a different corner.

   **Important framing, carried into the UI (`RunLibraryPanel.tsx`'s
   "Experimental" section) and worth restating here:** this makes the fit
   *runnable*, it does not give fInf independent empirical grounding.
   `vo2MaxMlPerKgPerMin` (from the VO2max estimator or manual entry), `f0`
   (a manual constant), and `fInf` (the thing being fit) are three coupled
   quantities — fInf comes out relative to whatever the other two
   currently are, and absorbs error in both. A real empirical anchor
   (tying the model to *observed* early-race power via an actual new loss
   term — the originally-imagined fix for (a)) is a separate, larger piece
   of work, deliberately deferred; it would give f0/VO2max themselves
   genuine grounding, which this doesn't attempt.

   (b) is unblocked but not resolved by data yet: `suggestRunsForFit`'s
   `durationSpread` bucket (`suggestRuns.ts`) surfaces candidates for the
   duration range this fit needs (the single longest available race plus
   others at least ~2x shorter), and the new fit reports
   `durationDiversityRatio` directly so the UI can flag when today's
   result is a rough guess rather than a firm number.
3. **HR↔power/pace calibration — built, scope narrowed after exploration.**
   The original framing ("lets a future HR-only run with no footpod get an
   effort estimate") turned out to already not apply to the common case:
   `analyzeRun` always derives `grossPowerWPerKg` from GPS pace + gradient
   via the Minetti cost curve, never from a device's own recorded power --
   so a normal GPS run never actually *needs* HR for an effort estimate.
   The only genuine "HR-only" case is a run with no GPS at all (e.g. a
   treadmill session), which the pipeline can't ingest today (hard
   requires lat/lon per point). Raised directly with the user: scope
   confirmed as **GPS runs only, no new ingestion path** -- build the
   calibration mechanism, HR zones, and a diagnostic overlay proving the
   fat-ox-curve reuse works, without inventing a treadmill/manual-entry
   format.

   `src/model/hrCalibration.ts`'s `fitHrToEffortCalibrationAcrossRaces`
   fits `effortFraction ≈ intercept + slope × heartRateBpm` via a single
   weighted least-squares regression pooling every (HR, effort) point
   across every selected race -- unlike the tau/fInf fits, this isn't a
   within-race fatigue shape, so it doesn't need their per-race-slope
   pooling trick; HR-to-effort should be a roughly stable athlete-level
   relationship across races. Restricted to the early ~65% of each race's
   own duration, per the cardiac-drift research above (10-15bpm typical
   drift over a long aerobic effort, worse in heat). Weighted by segment
   duration and by race recency, same convention as the other multi-race
   fits. `EffortTrendPoint` gained an optional `heartRateBpm` field
   (mirrors `surfaceUnpaved`) to carry HR into the fit.

   Verified with a synthetic recovery test first (known true slope/
   intercept + noise, confirms the fit recovers close to truth; a
   second test confirms points outside the early window are correctly
   excluded by corrupting them and checking the recovered slope is
   unaffected) before trusting it on real data. Auto-applies only when
   R² clears a documented (not tuned-to-pass) 0.5 bar -- a low R² is a
   legitimate result (this athlete's HR may just not track effort well),
   not a bug to work around.

   Real-data check (2026-07-22, 4 real races, downsampled for a browser
   demo -- not the full-resolution backtest the terrain multiplier got,
   since there's no equivalent "actual finish time" to validate an HR
   calibration against): effort fraction ≈ -0.914 + 0.0116 × heart rate,
   R² = 0.24 from 5287 pooled points across 4 runs -- below the 0.5 bar,
   so correctly *not* auto-applied, with the UI explaining why. This is
   the honest result for a rough demo dataset, not a claim the mechanism
   is broken; a real athlete's own consistent HR data should fit better.

   **Fixed: power is now smoothed before regressing against HR.** The
   first version above compared raw per-segment power to raw per-segment
   HR -- the user pushed back on this, on physiological grounds: the
   cardiac/pulmonary response to a change in output is lagged and
   effectively low-pass filtered, not instantaneous, so a point-by-point
   comparison would wash out a real relationship whenever effort is noisy
   at short timescales (terrain variation, walk/run transitions). Checked
   directly on real full-resolution power+HR data from 3 real ultras
   (Soria Moria, Ecotrail 80, Ås Backyard): pooled R² was 0.31 at zero
   lag/no smoothing, rose only to ~0.35 with the best fixed lag on HR
   (~30s), but rose to **~0.43** when power was smoothed over a trailing
   ~60-90s window before regressing against HR -- matching published
   VO2/HR on-transient time constants (roughly 20-45s for moderate
   exercise). A "sustained effort only" filter (steady 3-minute stretches)
   pushed R² to ~0.59 but kept only ~5% of points; smoothing alone was
   judged the better production tradeoff. `hrCalibration.ts` now smooths
   `grossPowerWPerKg` over a trailing 75s window (the empirical midpoint)
   before computing effort fraction, verified with a synthetic test that
   recovers a true slope through large high-frequency power noise a raw
   comparison would be swamped by.
4. **HR zone inputs on Settings — built, then removed.** `hrZoneModel` (%HRmax
   / %HRR-Karvonen / %LTHR / custom boundaries in bpm) shipped as a
   reference-only "Heart rate zones" fieldset -- always documented as not
   feeding any calculation (see the removed doc comments this replaced).
   Removed on user request once that "doesn't feed anything" fact was
   surfaced back to them directly ("remove the heart rate zones stuff if we
   don't use it") -- confirmed via a repo-wide grep that no model file
   (`solver.ts`, `ceiling.ts`, `hrCalibration.ts`, etc.) ever referenced
   `hrZoneModel`/`maxHrBpm`/`restHrBpm`/`thresholdHrBpm`/`customHrZones`
   before deleting them. The HR-effort calibration in stage 3 below is
   unaffected -- that's the one place HR actually drives a number, and was
   always a separate mechanism from these zone boundaries.
5. **Fat/carb-ox curve reuse — validated, not separately built.**
   `predictEffortFractionFromHr(hr, calibration) * ceilingPower(...)` gives
   a power estimate usable anywhere pace-derived power already is,
   including `substrate.ts`'s `splitPower`/`bonkPowerWPerKg` -- both are
   already agnostic to where a power number came from, so no new
   substrate-layer code was needed. Proven two ways: a unit test feeding
   HR-calibration-derived power straight into `splitPower`, and a real
   diagnostic overlay -- `PowerHrChart` (Analysis mode) now draws a third
   "HR-calibrated power" line alongside modeled and measured power,
   verified in a real browser against real GPS+HR+power data (Ecotrail 80)
   with no console errors. The overlay is the practical value delivered
   for GPS runs today: if the HR-derived line tracks modeled power early
   and diverges late, that's cardiac drift showing up exactly where
   expected, not a sign the calibration is wrong. A genuinely GPS-less
   (treadmill) ingestion path, which would be the other place this reuse
   could plug in, remains explicitly out of scope (see stage 3's note).

   **Follow-up: estimated heart rate on the results page — built.** The
   overlay above runs the calibration forward (HR → effort); a Planning-
   mode course has no recorded HR to run it on in the first place, so the
   useful direction there is the inverse: `predictHeartRateFromEffortFraction`
   estimates the HR this athlete would likely show at a given effort
   fraction. `ChartPoint` gained `estimatedHeartRateBpm`, computed per
   point from `grossPowerWPerKg`/ceiling when a calibration is applied
   (null otherwise); the split table gained a time-weighted "Est. HR"
   column, shown only when a calibration is configured. Verified in a real
   browser: sensible bpm estimates tracking terrain/pace across splits, no
   console errors.

Stages 1–5 are now built. Stages 1-2 work purely from power/pace data
already being parsed; stages 3-5 add HR-specific value within the scope
the user confirmed (GPS runs only) -- genuinely useful (zone awareness, an
independent effort cross-check, drift visualization) without overclaiming
a "HR-only" capability the pipeline doesn't actually support yet.

## 12. Future work: intensity-dependent fade, time-varying tracking, input provenance

**Goal** (user request): fit the *full* athlete model (VO2max, LT2, f0/fInf/tau,
durability) from a year or two of Strava history, with three specific asks:
(1) does that much data even identify the model, and does the fit need to
change to account for high-intensity races fading faster than low-intensity
ultras; (2) let the model *adapt over time* as the athlete trains; (3) let
manually-supplied values (VO2max, fat-ox points) carry a date and a
source/confidence, so a lab test outweighs a watch guess. Researched via four
literature sweeps (critical-power modeling, central/peripheral fatigue
physiology, VO2max estimation/wearable accuracy, and time-varying athlete
tracking) before designing anything — findings below, architecture after.
Nothing in this section is built yet.

### Q1: Is 1-2 years of Strava data enough?

**For tau/durability: probably yes — duration diversity is the thing that
matters, and a real training log has plenty of it.** Critical-power testing
literature (Simpson & Kordi 2017) shows 2 well-chosen durations beat 3 poorly
chosen ones; the failure mode is narrow duration *coverage* (Housh's
long-duration-only trials overestimated sustainable power by ~2x), not raw
count — exactly the lesson already learned the hard way in §5/§11's tau fits.

**For VO2max specifically: likely a real gap, and more Strava data doesn't
fix it.** VO2max is best constrained by short-to-moderate, near-maximal
efforts (the CP/W′ literature calibrates on ~2-15min trials). Race-performance
formulas degrade sharply as duration grows: at 100km, a performance-prediction
model explained only ~49% of variance without even using VO2max (Coquart et
al. 2023); at 166km, VO2max alone correlated r=-0.72 with performance and
VO2max+economy explained just 62% of variance (Sabater-Pastor et al. 2023) —
far weaker than the ~85%+ VO2max typically explains at marathon distance. An
ultra-runner's Strava history is mostly easy aerobic miles plus a handful of
multi-hour races — neither constrains VO2max well. **The fix isn't more
volume, it's coverage**: flag to the athlete that a 5k-30min hard effort
(race or time trial) is worth more for VO2max than another year of easy
mileage, and don't report a confident VO2max fit without at least one such
effort in the library.

Sources: [Simpson & Kordi 2017](https://www.researchgate.net/publication/311450049_Comparison_of_Critical_Power_and_W'_Derived_from_Two_or_Three_Maximal_Tests), [duration-choice sensitivity](https://pubmed.ncbi.nlm.nih.gov/9923729/), [Coquart et al. 2023, 100km](https://pmc.ncbi.nlm.nih.gov/articles/PMC9980800/), [Sabater-Pastor et al. 2023, 166km](https://pubmed.ncbi.nlm.nih.gov/36754060/)

### Q2: Does the fitting approach need to change?

Yes, in two ways — one straightforward, one genuinely open research territory.

**Straightforward: stratify by duration/intensity band instead of pooling
everything into one fit.** Short, hard efforts should drive VO2max/LT2/f0;
long, steady efforts should drive fInf/tau/durability. This is the same
lesson as §11's f0/fInf non-identifiability, just applied per-parameter
instead of per-race-duration.

**Open territory: intensity — not raw duration — looks like the real axis
for how fade sharpens, and no published model does this split.** The
hypothesis that races fade differently at different durations is directionally
right, but the mechanism isn't "long vs. short," it's *relative effort and
mechanical load*. The cleanest evidence: Saugy et al. (2013) found the 330km
Tor des Géants produced *less* neuromuscular damage than Millet et al.'s
(2011) 166km UTMB study — half the distance, more damage — attributed to more
conservative pacing over the longer race. Millet's UTMB data itself shows the
signature the current model is missing: central (neural) fatigue resolved
within 2 days, but peripheral (muscular/contractile) fatigue took ~9 days —
two mechanisms with different time courses, not one decay curve. A marathon,
by contrast, shows a central-dominant, peripheral-*sparing* pattern (no
low-frequency fatigue detected) — consistent with "shorter/harder = more
VO2max/central, longer/muscular = more peripheral," but driven by intensity
and eccentric load (descent), not elapsed time per se. No published paper
fits a two-component (central+peripheral) model, or an intensity-dependent
tau, at ultra timescales — this would be novel work, grounded in real
findings but without a formula to copy. **Recommendation: don't jump straight
to a redesigned curve.** First build a cheap diagnostic — plot each stored
race's own single-race tau (already computed by `fitTauMinutes`) against that
race's average relative intensity (`avgEffortFraction`, already computed by
`analyzeRun`) and its total descent. If a real relationship shows up in the
athlete's *own* data, that justifies the harder work of building an
intensity- or descent-dependent fade term next.

Sources: [Saugy et al. 2013, Tor des Géants](https://pmc.ncbi.nlm.nih.gov/articles/PMC3694082/), [Millet et al. 2011, UTMB](https://pmc.ncbi.nlm.nih.gov/articles/PMC3043077/), [Temesi et al. 2014, TMS central fatigue](https://pubmed.ncbi.nlm.nih.gov/24195865/), [Tiller & Millet 2025, muscle damage as primary ultra limiter](https://pubmed.ncbi.nlm.nih.gov/39405022/), [Drake, Finke & Ferguson 2023, power-law vs. critical-power](https://pubmed.ncbi.nlm.nih.gov/37563307/), [Maunder et al. 2021, "durability" as a 4th pillar](https://link.springer.com/article/10.1007/s40279-021-01459-0)

### Q3: Adapting over time, and weighting inputs by source

**Avoid a Banister-style fitness/fatigue convolution (CTL/ATL/TSB) — it's a
training-load score, not a physiological measurement, and it doesn't hold up
well even in its home domain.** TrainingPeaks' own documentation says CTL/ATL
are "relative indicators, not absolute predictors" that were never linked to
specific physiological events. A 2025 Bayesian re-analysis (Marchal et al.,
*Scientific Reports*) found the model's time constants are largely
non-identifiable and that adding the fatigue term didn't improve
cross-validated predictive accuracy — a textbook overfitting signature. Not a
foundation to build VO2max-tracking on.

**What real tools actually do instead is much simpler: rolling or decaying
windows, not sophisticated filtering.** Golden Cheetah refits its critical-power
model from the last 6 weeks; WKO5 uses a 90-day equal-weight window; Stryd
uses a 90-day window where the most recent ~30 days count fully and weight
decays toward zero after that. No peer-reviewed paper applies Kalman
filtering or Bayesian state-space tracking to VO2max/CP specifically — the
closest precedent is a within-session (not longitudinal) drift model.
**Recommendation: extend the existing weighted-least-squares fits
(`pacingFit.ts`) with a time-decay factor** —
`weight *= exp(-ln(2) * daysAgo / halfLifeDays)` multiplied onto the existing
`dtS` weight — rather than building a new estimation framework. A halfLife on
the order of 60-90 days matches what Stryd/WKO5 use in practice, and is
consistent with VO2max test-retest noise (CV 1-4%) being small relative to
multi-week training gains (4-10%+) — short enough to track real adaptation,
long enough not to chase noise.

**Dated, sourced manual inputs should be treated as anchor points with a
confidence weight, combined via inverse-variance weighting** — the standard
statistical tool for combining measurements of known differing reliability
(the same method used in meta-analysis and NIST metrology). Concretely,
`vo2MaxMlPerKgPerMin` (and eventually `fatOxPoints`) becomes a dated,
sourced history list rather than one scalar, and a resolver function
combines entries near "now" (recency-weighted) with the athlete's own
Strava-derived trend, each inverse-variance-weighted by source:
- **Lab test** (gas analysis): treat as near-ground-truth, tightest weight.
- **Race-derived (VDOT-style, from an actual maximal 5k-marathon effort)**:
  SEE ≈ 2-5 ml/kg/min in validation studies.
- **Wearable, moderate fitness**: MAPE ≈ 3-4% (Garmin Forerunner 245 study).
- **Wearable, well-trained athlete**: notably *worse*, not better — the same
  study found MAPE ≈ 9-10% (underestimating by ~6 ml/kg/min) in
  highly-trained runners specifically, the opposite of what "better data
  from fitter athletes" would suggest. This matters directly for an
  ultra-runner's own Garmin number.
- **Manual guess**: wide uncertainty, lowest weight.

No existing platform (Garmin Connect, TrainingPeaks, Stryd) documents doing
this kind of multi-source fusion for VO2max — it'd be a genuine differentiator,
not a known pattern to copy, but the underlying statistics (inverse-variance
weighting) are standard and low-risk to implement.

Sources: [TrainingPeaks, Performance Manager](https://www.trainingpeaks.com/learn/articles/the-science-of-the-performance-manager/), [Marchal et al. 2025, Banister model non-identifiability](https://www.nature.com/articles/s41598-025-88153-7), [Stryd critical power decay](https://blog.stryd.com/2019/08/22/auto-calculated-critical-power-depreciation/), [WKO5 Power-Duration Model](https://www.wko5.com/wko-power-duration-model-v2), [Molina-Garcia et al. 2022, INTERLIVE wearable VO2max meta-analysis](https://link.springer.com/article/10.1007/s40279-021-01639-y), [Forerunner 245 fitness-dependent accuracy, 2025](https://pubmed.ncbi.nlm.nih.gov/40770433/), [Polar OwnIndex ~30% overestimate in masters athletes](https://www.mdpi.com/2411-5142/10/4/431), [NIST inverse-variance combination of measurements](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC4551221/)

### Proposed staged architecture

1. **Bulk Strava backfill — built.** Pages through `/athlete/activities`
   (already supports `page`/`before`) storing lightweight summaries
   (distance, duration, elevation, avg HR/power) for a whole date range in
   ~15-25 requests, not 300-600 — full GPS points are only fetched lazily,
   once a run is actually selected. `suggestRunsForFit` ranks summary-only
   runs by likely usefulness: the VO2max bucket is restricted to the
   20-90min window `vo2MaxEstimate.ts` can actually use (see stage 3 below),
   and the durability bucket requires at least an hour (shorter runs can't
   meaningfully move an ultra-scale tau — see the fit's own "unresponsive"
   flag) and diversifies by descent-per-km proxy instead of just picking the
   longest few, since descent variety is what stage 4's diagnostic needs
   (that same bucket feeds both — there's no separate stage-5 bucket, since
   an advisor review flagged that spreading picks across duration/intensity
   wouldn't actually *decorrelate* them: this athlete's real training data
   sits on a diagonal, short-and-hard vs. long-and-moderate, so maximizing
   spread on a mixed-unit intensity axis would just re-pick the diagonal's
   extremes, not break the confound — the honest, buildable win is more
   races and descent variety, not manufactured decorrelation). A third
   `durationSpread` bucket preps for §11's still-unbuilt joint (f0, fInf,
   tau) fit: the single longest race plus others at least ~2x shorter, kept
   duration-only and unmixed with intensity for the same reason. A handful
   of genuinely useful runs can be approved and fetched without scanning
   hundreds of rows or risking Strava's rate limit. See
   `src/model/stravaBackfill.ts`, `src/model/suggestRuns.ts`,
   `RunLibraryPanel.tsx`.

   **Bug found and fixed (2026-07-22): the durability bar above only
   gated which summary-only runs were worth fetching, not which
   already-fetched runs actually fed the pooled fits.** Once a run had
   full GPS points -- whether fetched via a suggestion, backfilled
   directly, or uploaded manually -- it unconditionally joined every
   pooled fit (tau, fInf, the terrain multiplier, the HR calibration), no
   matter how short. Reported by the user: with 24 stored runs (mostly
   short daily training runs alongside a handful of genuine long races),
   the joint fit landed on an implausible fInf 0.74/tau 85min, and the
   terrain-multiplier backtest showed wildly inconsistent per-run errors
   (several runs' fitted-multiplier error *worse* than baseline by 20-30
   points). The existing "unresponsive" flag catches this only after the
   fact, as a diagnostic -- it doesn't stop short, noisy runs from
   distorting the search itself; enough near-flat short runs pooled
   alongside a few long races can pull tau toward a spuriously small
   value that trivially "fits" the short runs' near-zero slope without
   reflecting real fatigue-decay behavior. Fixed by exporting
   `DURABILITY_MIN_DURATION_S` from `suggestRuns.ts` and applying the
   same 1-hour bar inside `RunLibraryPanel.tsx`'s `runFit()`, filtering
   the shared per-run loop that feeds every pooled fit -- not just the
   fetch-suggestion step. Verified on a real mixed pool (4 real long
   races + 15 real 30-60min training runs): before the fix this is
   exactly the scenario that produced spurious results; after, "Left out
   15 runs under 60 minutes" is reported and the joint fit lands back on
   fInf 0.68/tau 297min, matching the same 4-race-only result validated
   earlier in stage 6 and PLAN.md §11. A new UI note reports how many
   runs were excluded this way, mirroring the existing transit-gap note.
2. **Time-decay weighting in the tau fit — built.** `fitTauAcrossRaces` takes
   an optional `{raceDates, halfLifeDays, now}`; each race's contribution to
   the pooled objective decays by `exp(-ln2*daysAgo/halfLifeDays)`, default
   75 days, adjustable in the UI. Only the multi-race fit needed this — a
   single race has no other race to be "more recent than." See
   `src/model/pacingFit.ts`.
3. **Dated, sourced VO2max history — built**, including auto-derived
   estimates from a recent hard effort. `FormInputs.vo2MaxHistory` replaces
   the old scalar; `resolveVo2Max` combines entries via inverse-variance (by
   source confidence) × recency (180-day half-life — VO2max moves over a
   training macrocycle, not day to day) into the single number
   `ceilingParams` needs. `loadFormInputs` migrates an existing pre-history
   save into one manual entry. See `src/ui/formInputs.ts`,
   `src/ui/InputsPanel.tsx`.

   `src/model/vo2MaxEstimate.ts` derives a candidate estimate from a single
   already-fetched run by inverting the app's own ceiling curve, rather than
   an external formula (e.g. Daniels-Gilbert) never validated against this
   app's Minetti-based cost model: `ceilingPower` is exactly linear in
   `vo2MaxMlPerKgPerMin`, so `avgEffortFraction` (from `analyzeRun`, computed
   against whatever vo2max is currently assumed) times that assumed vo2max
   recovers the true one — invariant to what was assumed, as long as the run
   was genuinely paced near-maximally for its own duration. Restricted to a
   20-90 minute window (below it the model's duration curve is flat at the
   LT2 cap; above it a run is endurance-paced, not near-maximal — shared with
   `suggestRunsForFit`'s VO2max bucket, which was previously an inconsistent
   120-minute cutoff despite its own comment citing 2-15min trials).
   Surfaced in `RunLibraryPanel` as a reviewable suggestion (adds a
   "race"-sourced history entry), never auto-applied — GPS data alone can't
   confirm a run was actually run near-maximally, only that its duration
   makes the assumption defensible.
4. **Diagnostic: does descent load actually predict this athlete's own
   tau? — built.** Reuses `fitTauMinutes` and `avgEffortFraction`;
   `totalElevationLoss` added to the pipeline (mirroring the existing
   `totalElevationGain` sum — descent wasn't tracked anywhere before this).
   `RunLibraryPanel` tabulates per-race tau vs. descent-per-km vs. intensity
   across already-fetched runs, with a Pearson correlation for each — the
   hypothesis specifically predicts a *negative* one (harder/more
   descent-loaded runs fading faster), not just any relationship. See
   `src/model/tauDiagnostic.ts`.

   Also added: `src/model/descentImpact.ts`, testing a sharper version of
   the descent hypothesis — that it's descent *covered fast* (eccentric
   loading/impact forces), not descent alone, that drives fade. Computed
   per-segment as descent-meters × that segment's own speed, summed and
   normalized per km (not total-descent × whole-race average pace, which
   would blend a fast downhill stretch and a slow flat stretch into one
   meaningless number). Kept alongside — not replacing — raw
   `descentPerKm`, so the two can be compared rather than assuming the
   sharper metric is automatically better. Important caveat surfaced in the
   UI: speed is baked directly into this metric, so it's confounded with
   `avgIntensity` the same way a fast race is both "intense" and "high
   impact" — the meaningful comparison is against intensity, not against
   raw descent (impact will tend to beat raw descent for reasons that have
   nothing to do with descent at all, purely from the speed term).

   **Speed²-weighted variant also built** (`descentImpactSquared` in the
   same file): kinetic-energy-proportional rather than linear-in-speed —
   impact/eccentric loading forces are often modeled as scaling with
   kinetic energy, at least as defensible as the linear version. Offered
   as a second, independent reading rather than a replacement (there's no
   established result saying which scaling is correct here); the diagnostic
   reports both variants' correlations side by side, plus a note that
   comparing the two against *each other* tells you whether the exponent
   matters at all — if they're about equally (un)correlated with tau, the
   library doesn't yet distinguish linear from quadratic.

   Other variants considered but not built, worth a follow-up if neither
   speed-weighted form shows a clean signal: **steep-grade-only
   thresholding** (only count descent below some grade, e.g. -8-10%, on the
   theory that gentle downhill roads don't load eccentrically the way
   steep technical trail does); and, if this ever feeds an actual
   durability *model* rather than just this diagnostic, a **cumulative**
   (running-total-so-far) form rather than a single race-level summary —
   the same way `durabilityDriftPerHour` would need to key off cumulative
   descent-impact-so-far, not a whole-race total, at each point in a race.

   **Confound found and fixed in `avgIntensity` itself.**
   `avgEffortFraction` is actual power ÷ the model's own duration-decaying
   predicted ceiling, computed against whatever `tauMin` the caller
   assumed — using one global default tau for races of very different
   lengths systematically inflated the reading for anything much longer
   than that tau's own timescale (a ~30h race read as 94% effort against a
   250min default tau, since the assumed curve had already decayed to
   near-fInf long before the race was done). Fixed by
   `raceDiagnosticPoint.ts`'s `buildRaceDiagnosticPoint`: fit each race's
   own tau first (already reported by the diagnostic), then recompute
   `avgEffortFraction` against THAT tau, not the global default. Verified
   on real data: Soria Moria 94%→55%, Ecotrail 80 101%→78%; the
   tau-vs-intensity correlation across all races went from an unstable,
   confounded reading to a consistent -0.60 at n=12.

   **Within-race redesign, not just a whole-race diagnostic — built.** The
   whole-race diagnostic above averages descent-load and fade over an
   entire race, which can't distinguish "this race was generally hard"
   from "a fast descent specifically degraded output afterward" — the
   actual physiological claim under test. `withinRaceDescentDiagnostic.ts`
   splits each race in half by elapsed time, computes early-window descent
   metrics (normalized per km) and the late window's own residual fade
   trend relative to the race's already-fitted whole-race tau (not a
   second independent fit). Validated with synthetic known-injected-effect
   and null-control tests (catching and fixing 3 real bugs in the
   synthetic course builder along the way: distance3D/horizontal
   derivation order, a bogus altitude-adjustment penalty from synthetic
   elevation, and an overly-strict null-control assertion) before trusting
   it on real data. Real data initially showed an unstable, wrong-signed
   correlation (+0.32 to +0.37) driven by two ~20-minute "races" whose late
   windows were too short to carry any real fatigue signal but dominated
   the small sample — fixed per the athlete's own hypothesis ("I doubt we
   will see any muscular fade in runs below 1 hour") by adding a
   `minLateWindowHours` floor (default 1h) alongside the existing
   point-count floor. Re-run: n dropped from 12 to 7, correlations flipped
   to the hypothesized direction (raw descent -0.58, descent impact -0.39,
   descent impact² -0.23) — the "real signal" gate stage 5 below was
   waiting on.

   **Follow-up: "running impact" metric built; checked for the same fade
   signal — a moderate negative correlation, but not descent-specific and
   not enough independent data to trust yet.** Separately from the
   descent-eccentric-loading work above, reverse-engineered an
   athlete-facing "running impact" score from an external source (ad hoc
   session: least-squares fit against 9 known (distance, elevation, score)
   tuples, validated out-of-sample on three independent held-out sets — a
   training week never seen while fitting, plus two point-to-point long
   runs/ultras with genuine ascent≠descent asymmetry, the only real
   leverage available to test whether descent should be weighted more
   heavily than ascent). The winning, best-generalizing model was the
   simplest one tried: distance plus a Minetti grade-cost "hill surcharge",
   2 parameters. Every 3-parameter variant that added an explicit descent
   term fit the two point-to-point runs almost perfectly but generalized
   *worse* on the May holdout — overfitting to two high-leverage points,
   not a real finding. Built as `src/model/runningImpact.ts`
   (`DEFAULT_RUNNING_IMPACT_COEFFICIENTS`: distance 6.9098/km, hill
   surcharge 10.6943/km).

   Wired into `withinRaceDescentDiagnostic.ts` as a fourth early-window
   predictor (`earlyRunningImpactPerKm`), reusing its existing early/late
   split rather than a fresh regression — the same time-confound control
   the descent metrics already get. Per-km normalization divides the
   distance term down to a constant, so — a first assumption caught and
   corrected before it shipped — this predictor isn't a time/distance proxy
   at all; it's driven entirely by early-window grade cost, a pure
   terrain-difficulty signal. What it *doesn't* isolate is descent
   specifically: it lumps ascent+flat+descent into one number, and its
   hill-surcharge term comes from Minetti *metabolic* cost, where
   gentle-to-moderate descent is cheaper than flat — so within the range
   most real descents fall in, steeper descent scores *lower* on this
   metric even as a genuine eccentric-damage effect would make the
   late-window residual more negative. A real muscular-fade effect
   specifically from descent would therefore show up as a *positive*
   correlation here, opposite the descent metrics' predicted sign — locked
   in via a synthetic test using gradients that stay inside the monotonic
   region of the cost curve (it stops being monotonic past roughly -20%,
   where the curve bottoms out).

   Run against real data via `scripts/testRealStravaFit.ts` across three
   overlapping real race samples (`suggestRunsForFit` reselects its
   candidate pool per date range, so these aren't nested subsets of each
   other): +0.58 (n=6), -0.76 (n=7), -0.89 (n=8). The apparent sign flip
   didn't survive a second look — the n=6 reading is a single-point
   artifact: one race's late window read +66.6%/h (wildly outside every
   other race's range, next-most-extreme is -26.5 — almost certainly a
   pacing/GPS artifact the 1h-window floor doesn't screen for), and it
   alone accounts for essentially the entire positive covariance sum;
   dropping it turns the same n=6 sample negative (-0.78), in line with the
   other two. So the honest read is: a moderate, consistently-signed
   negative correlation (~-0.8) across the samples once that one outlier is
   set aside — but since this correlation is (by the algebra above) really
   a terrain-difficulty signal rather than a descent-specific one, a
   negative reading is exactly as consistent with "hilly early miles
   predict a generically harder race" as with a genuine descent-driven
   eccentric effect, and it can't distinguish the two. Combined with only
   6-8 races, overlapping (non-independent) samples across the three runs,
   and 4 metrics tested at once (undocumented multiple-comparisons
   exposure), this doesn't clear the bar the descent metrics needed before
   feeding stage 5's durability term. No durability-term change follows;
   logged as a real but not-yet-actionable lead, worth another look once
   more within-race-diagnostic-eligible races accumulate.

   **Re-checked with more data (2026-07-22): the signal got weaker, not
   stronger.** The run library has grown substantially since the reads
   above (n=16 runs/legs now qualify for the within-race diagnostic, up
   from 6-8). Re-running the same diagnostic against all of it: raw
   descent -0.21, descent impact -0.21, descent impact² -0.22 (down from
   -0.58/-0.39/-0.23 at n=7), and running impact +0.19 (vs. the earlier
   ~-0.8 read across three small overlapping samples, one of them driven
   by a single-point outlier). None of these clear the ~-0.5 bar this
   project treats as "worth building" elsewhere. The direction of travel
   is the more informative part: a real, robust effect should firm up
   with more independent data, not fade toward zero — this pattern (strong
   in a small, overlapping sample; weak once the sample roughly doubles)
   is the signature of small-sample noise, not a signal getting clearer.
   Read together with the caveats already logged above (few races,
   overlapping samples, multiple comparisons, a metric that can't actually
   distinguish "generically hilly" from "descent-specific"), the honest
   conclusion is now firmer: this lead does not clear the bar for a model
   change, and more data alone doesn't seem to be the missing ingredient —
   a differently-designed diagnostic (or the steep-grade-only/cumulative
   variants floated above, still unbuilt) would be needed to actually
   settle it, not just a bigger sample of the same one.
5. **Descent/eccentric-load-dependent durability term — built**, once the
   within-race diagnostic above cleared its own "real signal" gate (n=7,
   all three descent-exposure forms negatively correlated with late-race
   fade in the hypothesized direction). Added as a second, independent
   multiplicative drift term in `ceiling.ts`
   (`durabilityDriftPerDescentUnit` / `CeilingInput.descentExposure`),
   composing with — not replacing — the existing time-based
   `durabilityDriftPerHour`. All three descent-exposure forms from stage 4
   (raw descent, descent×speed, descent×speed²) are kept as live
   candidates rather than picking one; `ceiling.ts` itself is agnostic
   about which metric `descentExposure` represents — that choice belongs
   to the caller.

   `descentImpact.ts`'s per-segment core was extracted into
   `descentStepForSegment` so the whole-array summaries, `pacingFit.ts`'s
   incremental per-point tracking, and `solver.ts`'s incremental
   prediction-time tracking share one elevation-delta/pause-exclusion
   implementation instead of three. `pacingFit.ts` gained cumulative
   descent fields on `EffortTrendPoint`, a single-race fit
   (`fitDurabilityDriftPerDescentUnit`), and a pooled multi-race fit
   (`fitDurabilityDriftPerDescentUnitAcrossRaces`, mirroring
   `fitTauAcrossRaces`'s per-race-squared-slope pooling — needed once a fit
   has to span a training set of races, not just recover a rate from one).
   `solver.ts`'s `SolverInputs` gained `descentExposureBasis`, tracked via
   the segment's own *simulated* speed during forward simulation,
   deliberately NOT via `descentStepForSegment`'s recorded-pace speed — a
   planning-mode course typically has no timestamps at all, and even a
   previously-recorded GPX's pace isn't what the solver is predicting.

   Every new fitting mechanism was verified with a synthetic
   known-injected-rate recovery test before being trusted, same discipline
   as stages 1-4. One real trap surfaced during that verification:
   `solver.test.ts`'s first synthetic descent course reused a fixture that
   pinned `elevation` at 0 regardless of gradient (fine for the grade-cost
   tests it was built for), which made the descent term's own test
   exercise ~1% of the intended exposure and pass for the wrong reason —
   fixed by building a course whose elevation genuinely accumulates, and by
   choosing an effort level with enough headroom above the walk-speed cap
   that the effect shows up as a graduated pace change, not a discrete
   run/walk mode flip that's identical regardless of the rate's magnitude.

   **Out-of-sample backtest tooling — built and run.**
   `scripts/backtestFinishTime.ts` fits (fInf, tau) and a per-basis descent
   drift rate on a training window of past races, excluding one named
   target race, then predicts that race's finish time via the real solver
   (`findSustainableTheta`) and compares it to what actually happened —
   reporting all 4 candidates (baseline + 3 descent bases) against the
   actual recorded moving time. This is the first genuinely predictive
   check in this project (everything above validates retrospective fit,
   not prediction of a held-out race) and is meant to be the actual
   arbiter of whether any descent form earns a permanent place in the
   model. **Important interpretive caveat:** within one race, cumulative
   descent exposure is close to monotonic in elapsed time, so a good
   in-sample fit (`fitDurabilityDriftPerDescentUnitAcrossRaces` flattening
   the training races) is close to guaranteed by construction and easily
   confounded with tau/time-drift already explaining the same trend — it
   is NOT evidence the term matters. Only the backtest script's held-out
   comparison is.

   **General mechanism added mid-investigation:
   `informativeRaceCount`.** The first Soria Moria run below fit an
   implausible tauMin (34.6h, longer than the race itself). Investigating
   why surfaced a general failure mode, not a Soria-Moria-specific one: a
   pooled fit's "unresponsive" races (already tracked) contribute
   approximately nothing to the pooled objective, so if only ONE race in
   the training set is actually responsive, the "pooled across N races"
   result is really just that one race's own idiosyncratic pacing wearing
   a multi-race label. `fitTauAcrossRaces`, `fitFInfAndTauAcrossRaces`, and
   `fitDurabilityDriftPerDescentUnitAcrossRaces` now all report
   `informativeRaceCount` alongside their per-race `unresponsive` flags;
   `MIN_INFORMATIVE_RACES` (2) gates trust in `backtestFinishTime.ts`'s
   three-tier fallback (joint fit → tau-only fit → hold current defaults,
   each tier requiring enough informative races) and in a new
   `RunLibraryPanel.tsx` warning, mirroring the existing
   `durationDiversityRatio` treatment. Not a backyard-ultra-specific fix —
   it generalizes to any training set where only one race (for any reason)
   actually constrains the parameter.

   **Real results, both named cases, re-run with the gate (2026-07-19):**

   *Soria Moria til Verdens Ende* (target: 2026-05-30, 171km/~24.5h;
   27 candidate races from 2025-01-01 to 2026-05-30): the joint fInf/tau
   fit's own tau-only fallback reported **informativeRaceCount=1/27** — the
   previous 34.6h tauMin (and, after excluding the 106.9km backyard ultra
   with `--exclude="Backyard"`, the revised-but-still-implausible 19.7h)
   were both driven by a single race, confirmed by re-running with and
   without the exclusion: identical informativeRaceCount=1/27 either way,
   so the backyard ultra was never the actual cause. With the gate
   correctly refusing both and holding tau=250min/fInf=0.38 (the
   configured defaults) instead, the baseline prediction improved
   dramatically: **-9.2% error** (22h17m33s vs. the actual 24h33m16s) —
   far closer than either "fitted" version's -26.8%/-24.7%. All three
   descent-drift bases were also correctly skipped (0/27 informative each).
   This is real evidence the mechanism works: refusing an unsupported fit
   and falling back to sane defaults out-predicted trusting the fit, not
   just "looked safer" in the abstract. What's left unresolved: this
   athlete's real training data (as backfilled so far) simply doesn't
   contain more than one race anywhere near ultra-length, so tau/fInf
   aren't genuinely identifiable for this distance scale yet, and the
   descent term has no signal to learn from either — more long training
   races, not a smarter fit, is what Soria Moria actually needs next.

   *Ecotrail 80* (target: 2025-05-24, 80km; 25 candidate races from
   2024-01-01 to 2025-05-24): the joint fit here IS well-supported —
   informativeRaceCount=15/25, durationDiversityRatio=9.6, fInf=0.529,
   tauMin=169min — a genuine pooled result, unlike Soria Moria's. Baseline
   underpredicted the actual 8h24m50s finish by -5.0% (7h59m37s).
   `descentMeters` (informativeRaceCount=4/25) improved on it substantially
   — 8h23m58s, essentially exact at -0.2% error. `descentImpact` and
   `descentImpactSquared`, previously reported as -2.1%/-3.5% improvements,
   turned out to be supported by only 1/25 and 0/25 informative races
   respectively once checked — the gate now correctly skips both rather
   than reporting numbers from what amounts to zero or one race's descent
   pattern. So the real, trustworthy result here is narrower than first
   reported: **one supportive out-of-sample data point, `descentMeters`
   only.**

   Net, honestly: one real, well-supported out-of-sample result favoring
   the descent term (Ecotrail 80, `descentMeters` basis, -0.2% vs. -5.0%
   baseline), and one race (Soria Moria) where neither tau/fInf nor any
   descent basis could be tested at all due to insufficient long training
   data — not a null result on descent-based durability, an absence of a
   result. Not enough to declare any basis "the" answer yet — more
   held-out cases, and especially more *long* training races for the
   athlete's ultra distances, are the natural next steps.

   **Second interpretive caveat, specific to the two speed-weighted
   bases:** `descentImpact`/`descentImpactSquared` are fit (in
   `pacingFit.ts`, via `descentStepForSegment`) against each training
   race's *actual recorded* descending speed, but predicted (in
   `solver.ts`'s `simulate`) against the solver's own *simulated* pace for
   the target race — those two speeds aren't the same thing, so a rate
   fit under one doesn't necessarily transfer cleanly to the other.
   `descentMeters` has no speed term and isn't affected by this — it's the
   clean primary basis to trust at face value; read `descentImpact`/`²`
   backtest results with this mismatch in mind, not as directly comparable
   to `descentMeters`'s. The principled fix (re-deriving exposure from the
   solver's own simulated speeds on the training races, not their recorded
   ones) is real work and only worth doing if the backtest shows a
   speed-weighted basis outperforming `descentMeters` despite the handicap
   — not worth building speculatively before that signal exists.

6. **Terrain surface cost — built, then substantially revised.**
   Investigated whether unpaved/technical terrain (not just gradient)
   predicts additional slowdown beyond what the Minetti cost curve already
   captures.

   **Surface classification — built.** `src/model/surfaceExposure.ts`'s
   `attachSurfaceData` classifies each course segment as paved/unpaved via
   a public OpenStreetMap map-matching lookup (Valhalla's
   `trace_attributes`, see `src/ui/surfaceLookup.ts`/`api/surface.ts`),
   fetched once per run and cached (`StoredRun.surfaceEdges`). Maps
   Valhalla's sequential edges (surface + length, in route order) onto
   this app's own resampled segments by cumulative-distance fraction,
   scaling for the two pipelines' slightly different total distances.
   Fails silently (leaves a run's segments with `surfaceUnpaved:
   undefined`, distinct from `false`) rather than surfacing an error —
   callers already have to handle "no data" for a fresh course anyway.

   **First mechanism: cumulative durability drift — built, then
   reverted.** Modeled surface the same way as stage 5's descent term: a
   fraction-of-ceiling-lost per unpaved meter covered so far, composing
   with the existing `durabilityDriftPerHour`/`durabilityDriftPerDescentUnit`
   terms in `ceiling.ts`. A leave-one-out backtest across real races
   (holding tau/fInf fixed per fold) showed this fit far worse than a
   flat, instantaneous alternative (~25% mean error vs ~9%, see below) —
   technical terrain appears to cost more to move across right there, not
   to accumulate fatigue that lingers once back on pavement. Fully
   reverted rather than left as dead/disabled code: `CeilingInput`'s
   exposure field, the ceiling composition term, and the cumulative-
   exposure tracking in `pacingFit.ts`/`solver.ts` were all removed.

   **Second mechanism: flat cost multiplier — built and shipped.**
   `unpavedCostMultiplier` in `solver.ts`/`analysis.ts` multiplies
   `costOfRunning`/`costOfWalking` on segments classified unpaved, with
   zero carryover to subsequent paved segments — an instantaneous, not
   cumulative, penalty. A third alternative, a hard speed cap on unpaved
   terrain (mirroring `maxDescentSpeedMs`, motivated by the effort-
   fraction finding below), was also built and compared honestly; it fit
   worse (~13% vs ~9%) and was removed — a cost multiplier apparently
   captures the gradient-dependence of technical terrain (steep+technical
   costs more than flat+technical) that a flat speed cap can't.

   **Fitting method: effort-fraction gap — built, then found flawed.**
   The first production fit (`fitUnpavedCostMultiplierAcrossRaces`)
   searched for the multiplier that equalized recorded effort fraction
   between unpaved and paved segments, mirroring stage 5's "pool per-race
   squared slope" pattern. A real-data check found this athlete's own
   recorded effort fraction is actually flat or slightly *negative* on
   unpaved terrain — they aren't producing more power there, if anything
   less; they simply move slower, likely a technical-terrain speed
   constraint (footing, navigation) rather than a metabolic one. This
   meant the objective structurally could not recover anywhere near the
   multiplier a direct finish-time backtest showed the mechanism actually
   needs (~1.1x vs ~1.5x): it was searching for a signal (elevated
   effort) that doesn't exist in this data, even though the underlying
   cost-multiplier mechanism itself is sound.

   **Rewritten to fit directly against finish time — built and
   validated.** `fitUnpavedCostMultiplierAcrossRaces` now takes each
   training race's full segments plus actual recorded finish time (not
   just lightweight trend points) and searches for the multiplier that
   best predicts finish time via the real solver (`findSustainableTheta`),
   holding tau/fInf fixed — the same "one axis at a time" approach as
   every other fit in this file, but the first one here needing a real
   forward-simulation per candidate rather than free arithmetic over
   precomputed points. Meaningfully more expensive (a "Fit" click now runs
   dozens of real solver simulations); kept tractable with a coarser
   search grid and reduced solver precision during the search only
   (`FIT_SEARCH_SOLVER_OPTIONS`), never for the real predictions the
   fitted multiplier later drives.

   **Leave-one-out backtest, real data (2026-07-22):** across 7 long real
   races (≥40km), holding tau/fInf fixed per fold and fitting the
   multiplier from only each fold's own training races: baseline (no
   terrain effect) 25.4% mean error → **8.1%** with the fitted cost
   multiplier (shipped production code, not a scratch reimplementation).
   Fitted multipliers were tightly clustered (1.5-1.7x — this athlete
   moves roughly 50-70% slower per unit metabolic cost on unpaved
   terrain) across all folds, not noise. For comparison, the disproven
   alternatives backtested at: cumulative drift ~25% (no better than
   baseline), speed cap ~13%, effort-fraction-gap-fit multiplier ~25%
   (same fit-method problem as above — the fitted multiplier collapsed
   toward ~1.1x, near-zero net effect).

   **A second, unrelated data-quality issue found and fixed along the
   way: transit gaps.** One of the original marquee "long race" backtest
   targets (`Morning Run`, 2025-10-19, nominally 55.9km/3.35h) turned out
   to include two GPS gaps at ~40-50km/h with zero recorded running power
   — a train ride embedded in the middle of a real run, not a mislabeled
   activity as first suspected. Contaminated every backtest run before it
   was found (baseline error alone dropped from 27.9% to 25.4% once
   excluded). `src/gpx/transitGap.ts`'s `splitAtTransitGaps` now detects
   this automatically (a raw, pre-resample point-to-point step implying
   >7 m/s over >300m — has to run on raw points, since the pipeline's
   fixed-distance resample linearly interpolates straight across a gap
   like this, smearing one huge jump into many innocuous-looking segments
   rather than one obvious spike) and splits the run into its genuine
   contiguous legs, wired into `RunLibraryPanel.tsx`'s training-data build
   and diagnostics — the real running on either side of a transit gap is
   still used, just as separate legs, instead of discarding the whole
   recording.

   **Follow-up: does the full surface-type granularity help? Checked
   twice, negative both times.** The user asked whether using Valhalla's
   full surface vocabulary (gravel/dirt/compacted/path), not just binary
   paved/unpaved, would improve on the single flat multiplier. First
   check: pooled effort fraction by surface type across 145 runs (not
   just the 7-8 marquee races) -- a real, orderly pattern held up with far
   more data than before: paved 88.3% > dirt 81.6% > gravel 76.9% ≈
   compacted 75.1% > path 66.2%, with path showing the largest gap (-22pp
   from paved) across 73 diverse runs. That motivated retesting the
   2-group finish-time backtest (see stage 6 above) along a path-vs-rest
   split instead of the earlier failed gravel-vs-rest one. Result: 25.4%
   baseline → 10.1% -- better than gravel-vs-rest's 13.5%, but still worse
   than the single multiplier's 8.1%, and path's own multiplier landed
   exactly at its search boundary (1.00x, no effect) in every fold, with
   all the cost pushed into the other category. Real, informative, and
   negative: this athlete's raw effort genuinely varies by surface type
   (confirmed with much more data than the first pass), but that finer
   behavioral signal doesn't translate into a better finish-time-
   prediction mechanism for this solver-based approach -- the extra
   parameter doesn't earn its keep for that specific objective. Binary
   paved/unpaved remains the shipped granularity.

   **Third attempt: derive the path multiplier from real device power
   instead of the solver's own effort fraction. Bug found in the second
   attempt's scratch harness; still negative once fixed.** The user
   pushed further: instead of comparing whole-run/whole-race averages
   (confounded by each run's own pacing intensity, and circular if
   "power" is derived from the model's own Minetti cost curve — at fixed
   gradient, model-power *is* speed, so bucketing by it and looking at
   speed can't show a surface effect by construction), bucket small
   segments by *real device power* (Stryd, recorded independently of any
   cost model — 109 cached runs have both) and gradient, then compare
   achieved speed across surface types within each cell. Result: a real,
   consistent, non-circular signal -- "path" is 9-31% slower than paved at
   the same real power and same gradient, holding across all 20
   independent (gradient × power) cells tested (dozens of runs and
   hundreds-to-thousands of segments per cell), worsening on steeper
   climbs and at higher effort. Gravel/dirt/compacted showed no consistent
   pattern. Converting the weighted-mean speed ratio to an implied cost
   multiplier (cost_path/cost_paved = v_paved/v_path at fixed power and
   gradient) gave a candidate of **1.164x**.

   Backtesting that fixed candidate against the held-out races surfaced a
   real bug in the second attempt's scratch categorization code: it
   classified each segment by what *fraction of the whole course up to
   that point* was path/other-unpaved (a cumulative running average), not
   by the surface at that specific point. Since path rarely exceeds 50% of
   a course's cumulative distance, "path" was essentially never assigned
   anywhere -- which is exactly why that attempt found path's own
   multiplier parked at its search boundary (1.00x, no effect) with all
   cost pushed into "other": there was effectively no "path" category to
   fit. Fixed with the same point-level lookup already used for the
   effort-fraction pass (binary search on Valhalla edge boundaries, no
   cumulative averaging).

   With that fixed, the real-power-derived 1.164x candidate was backtested
   the same way as every other mechanism here -- LOO across the 7 marquee
   races, tau/fInf refit per fold, all three variants computed in the same
   harness for a fair comparison: baseline (no terrain effect) 25.3% →
   **24.3%** with the fixed 1.164x path-only multiplier, vs. **7.7%** for
   the shipped single flat paved/unpaved multiplier (refit per fold, lands
   around 1.8-1.9x) -- confirming the harness now reproduces the
   previously-documented ~8.1% once both the categorization bug and the
   duration-filter bug (§12 stage 1) are fixed. The real-power signal is
   genuine but far too small: 1.164x barely moves the needle, nowhere
   close to the ~1.8x the finish-time objective actually needs. Most
   likely explanation: the momentary power-vs-speed relationship measured
   on ordinary daily training runs (fresh legs, familiar local trails)
   doesn't capture what a 15-25 hour technical ultra actually costs on
   unpaved terrain -- fatigue, night navigation, and accumulated caution on
   technical footing compound in a way a single power/speed snapshot
   can't see. Real, informative, and negative a third time: binary
   paved/unpaved remains the shipped, best-validated mechanism.

Stages 1-6 are now built. Stages 1-4 (plus the avgIntensity/within-race
fixes folded into stage 4 above) are well-supported by existing literature
and directly extend code that already existed; stage 5 is explicitly
exploratory — its mechanism, fitting, and prediction wiring are built,
unit-tested, and now backtested against two real held-out races (see
above), with one supportive result (Ecotrail 80, `descentMeters`) and one
inconclusive one (Soria Moria, where the surrounding fInf/tau fit itself
looks unreliable). That's early evidence, not a settled result — flag any
of its predictions as exploratory in the UI, the same way the single-race
tau fit already flags negative-split ambiguity, until more held-out cases
back it up. Stage 5's target was sharpened by an independent design
review — see §13. Stage 6 is the most rigorously backtested mechanism in
this project so far (a direct, zero-leakage, held-out finish-time
comparison across 7 real races, not just an in-sample trend fit), and its
final form is genuinely surprising relative to the initial hypothesis: the
data ruled out both the mechanism the project started with (cumulative
drift) and the fitting method built for its replacement (effort-fraction
matching), and only converged on the shipped version after the actual
prediction objective was used to arbitrate between candidates rather than
a proxy.

## 13. Second-opinion design review — comparison against a mechanistic 5-layer model

A separately-written design document (5 layers: terrain demand, aerobic
supply w/ fade, W′/critical-power anaerobic buffer, substrate/glycogen, and
mechanical/muscular fade) was compared line-by-line against what's actually
implemented (`ceiling.ts`, `minetti.ts`, `substrate.ts`, `solver.ts`,
`pacingFit.ts`) and against §12 above. Full comparison for reference; the
one actionable outcome is folded into stage 5 below.

**Confirms, no gap:** gait selection already goes beyond the doc's own
"first cut" (compares achievable speed under both gaits' cost curves rather
than a grade threshold); the descent speed cap (`maxDescentSpeedMs`) already
exists for the same reason the doc cites (Minetti's downhill
predicted/measured speed ratio ~3.4×, eccentric efficiency −1.2 — both
independently confirmed in this session's own research); altitude
correction is an exact formula match; gut-ceiling-on-oxidized-carb (not
intake) is already correct; the tau fit already works at segment
resolution and already regularizes by fixing lab-measured params and
fitting only the latent coefficients — both explicitly recommended in the
doc as if novel, already standard practice here.

**Sharpens something already known to be broken (folded into stage 5):**
PLAN.md/`pacingFit.ts` already documented that `durabilityDriftPerHour`
(linear in elapsed time) is collinear with tau's exponential decay — both
are functions of the same clock, so one race can't separate them. The
design doc reaches the identical diagnosis independently and proposes a
concrete fix: key durability to cumulative supra-threshold + eccentric
work ("E_hard"), not wall-clock time. **Stage 5 is retargeted around this
specifically** — descent load (proportional to cumulative eccentric work)
is the concrete E_hard proxy to test in stage 4's diagnostic, not a vaguer
"intensity" signal.

**Genuinely new, not built or planned elsewhere:**
- **W′/critical-power anaerobic buffer for climbs.** Nothing currently
  represents momentarily exceeding sustainable effort on a steep climb and
  recovering on the descent — `solver.ts` applies one fixed effort fraction
  uniformly. Matters most for technical/mountainous courses. Real new
  state/dynamics and its own calibration need (short hard efforts, distinct
  from stage 3/4's VO2max-hunting).
- **Fat-oxidation ceiling rising as glycogen depletes.** `substrate.ts`'s
  `foPeakGPerMin` is a flat constant; established physiology says the
  crossover shifts rightward (more fat-friendly) as glycogen falls. Not
  modeled.
- **Terrain roughness penalty**, especially downhill — nothing tracks
  course technicality; Minetti's own paper flags treadmill-smooth data
  understating real-terrain cost.
- **Prediction intervals, not just a point estimate — built.** Planning
  mode used to output one deterministic finish time only. Before building
  anything, consulted on what the range should actually represent: a full
  Bayesian uncertainty quantification (or anything folding in day-of
  execution variance and structural model error) would need real-world
  calibration data this project doesn't have -- only two backtest
  residuals exist so far (-0.2%, -9.2%), nowhere near enough. Settled on a
  narrower, honest scope instead: a **fade-parameter sensitivity band** --
  how much the predicted finish time would shift if tau were slightly
  different, given how well the athlete's own training data actually pins
  it down. Explicitly NOT a real-world confidence interval; explicitly
  documented as excluding weather, fueling execution, and structural
  model error.

  `src/model/finishTimeRange.ts`'s `predictFinishTimeRange` bootstraps tau
  only (not the joint fInf/tau fit -- ~15-25x cheaper per call, and running
  the full 2-D search ~100 times would be too slow for an interactive
  button), holding fInf at whatever the point estimate resolved to. Reuses
  a newly-extracted `fitTauFInfWithSupportGate` (promoted from
  `scripts/backtestFinishTime.ts`'s own inline three-tier fallback) for
  both the point estimate and, cheaply, each resample. A resample that
  can't itself clear the same `informativeRaceCount` gate the point
  estimate had to clear is **skipped, not substituted with a default** --
  mixing "genuinely refit" and "fell back to defaults" samples in one
  distribution produces a bimodal, meaningless spread. This was a real
  risk flagged before writing any code: naive bootstrap-over-races is
  degenerate at low `informativeRaceCount` (exactly Soria Moria's real
  regime), and the fix generalizes directly from the guard already built
  for that case -- when the point estimate itself can't clear the gate,
  `predictFinishTimeRange` returns `null` (no band at all) rather than a
  falsely narrow or bimodal one.

  Verified with synthetic tests: null on an under-supported fit,
  monotonic low/median/high ordering plus full sample/skip accounting on a
  well-supported one, deterministic given the same seeded RNG, and (once a
  noiseless-synthetic-data trap was caught -- perfectly clean races all
  recover the same tau regardless of which get resampled, so real
  cross-race disagreement had to be injected to test this at all) a
  measurably narrower band from more informative races than fewer.

  Wired into the UI: `RunLibraryPanel` reports the races/raceDates behind
  its latest fit up to `App.tsx` via a new `onRacesFitted` callback; the
  Results tab's new `FinishTimeRangePanel` is an explicit on-demand button
  (bootstrap is too expensive for a live recompute-on-keystroke) showing
  either the band with its caveat text, or an insufficient-data message
  when `informativeRaceCount` is too low -- smoke-tested against a real
  dev server via headless Playwright.

  **Follow-up: a confidence interval on tau itself.** A CI on the fitted
  parameter is a cleaner statistical question than the finish-time band --
  "how much would tau vary across resamples of my own training data" needs
  no day-of/structural-error scoping the finish-time range needed, and
  needs no target course or solver at all. The bootstrap machinery already
  existed inside `predictFinishTimeRange`; it just discarded the resampled
  `tauMin` values after handing them to the solver. Extracted into
  `pacingFit.ts`'s `bootstrapTauConfidenceInterval` (same skip-don't-
  substitute-defaults discipline as before), which `finishTimeRange.ts` now
  calls as a first pass before running the solver on each retained tau
  sample -- one shared bootstrap loop instead of two. Surfaced directly in
  `RunLibraryPanel`'s Athlete tab next to the existing tau fit ("Estimate
  tau confidence interval"), reusing that fit's own races/raceDates with no
  need for a Planning course.

  **Follow-up: actionable "what would improve this fit" advice.** The fit
  already computed `informativeRaceCount`, `durationDiversityRatio`,
  `hitSearchBoundary`, and now the tau CI's own width -- but a caller had
  to interpret those numbers itself to know what to actually do.
  `pacingFit.ts`'s new `suggestFitImprovements` turns them into concrete
  advice: too few informative races -> add multi-hour efforts; low
  duration diversity -> add a race at least MIN_DURATION_DIVERSITY_RATIO x
  longer or shorter ("your long runs are too similar in length"); a hit
  search boundary -> add a longer/shorter run in that direction; a tau CI
  wider than ~30% of its own point estimate (a heuristic flag, not a
  calibrated threshold) -> add more, especially long, runs. Reports a
  reassuring "looks fine" entry when every check clears rather than an
  empty list. Surfaced as a combined "What would improve this fit?"
  section in the Athlete tab, next to the tau/fInf fits and the CI.
- Poles/hiking economy adjustment — real but niche.

**One citation flag:** the doc states Riegel's exponent runs "1.1–1.2+ for
ultras" as if literature-established. This session's own research for §12
checked that specific claim and found no peer-reviewed source for a
corrected ultra exponent — those numbers "circulate only in uncited
coaching blogs." Everything else checked (the CP 2-20min validity window,
Maunder/durability, the Minetti downhill/eccentric findings) independently
confirmed against sources already verified for §12.

**Disposition:** W′/CP, the glycogen-dependent fat ceiling, and terrain
roughness are logged as candidate future stages, each its own scope of
work — not folded into stage 4/5. Prediction intervals (above) are now
built. Proceeding with stage 4 as scoped, testing tau against descent load
specifically (not just generic "intensity") per the sharpened stage 5
target above.

---

## 14. Plan B — segment-level slowdown-factor regression (new fitting method)

**Goal (user request, 2026-07-23):** replace how the aerobic-fade part of the
model is fit. Everything through §13 fits parameters *indirectly*: pool
whole races, forward-simulate a candidate parameter set through the solver,
and search for the value whose predicted finish time best matches what
actually happened. That gives one usable data point per race (dozens of
races, at best). Plan B fits *directly*: cut every GPX in the athlete's
run library into segments that are internally consistent in grade and
surface, read off each segment's own speed and power, and regress pace
directly against a linear combination of slowdown factors — surface
(external) and aerobic fatigue + accumulated impact/distance (internal).
Thousands of segments across the whole library, not dozens of races.

**Confirmed with the user: Plan B replaces the tau/f0/fInf duration-decay
curve specifically** (`ceiling.ts`'s `sustainableFraction`), not the
surrounding architecture. `minetti.ts`'s cost curves, `substrate.ts`'s
glycogen model, and `solver.ts`'s forward-simulation/bisection-on-θ
machinery all stay. What changes is *what drives the power ceiling down
over the course of a race* — instead of an assumed exponential-decay shape
in elapsed time, it's whatever fatigue proxy this regression finds actually
explains the athlete's own pace decrement, wired in at the same
composition points `ceiling.ts`/`solver.ts` already expose (a ceiling-side
term for aerobic fatigue, a cost-multiplier-side term for impact — see
"Two internal channels, not one" below). Surface reuses the existing
`unpavedCostMultiplier` composition point in `solver.ts`/`analysis.ts`
directly; only *how its value is fit* changes.

### Why this can work where the whole-race approach struggled

§12 stage 5's within-race descent/fatigue diagnostics are the closest thing
already built to Plan B, and they're the honest reason for extra caution
here, not just optimism: the descent-vs-fade correlation *weakened* as more
data came in (-0.58 at n=7 whole-race-halves → -0.21 at n=16) — the
signature of small-sample noise fitting itself to a hypothesis, not a real
effect firming up. That diagnostic had, at best, ~16 data points (one
early/late split per race). A segment-level regression over the same
library has thousands — real statistical power to detect an effect that
size, if it's real, instead of reading tea leaves in n=16. But this cuts
both ways: if the effect really is that weak, more power will show that
clearly too, and Plan B should be prepared to report a genuine null on the
internal-fatigue side rather than manufacture a coefficient because the
regression can always produce *some* number.

### Stage 0 (gate, do this first): does measured power actually follow the Minetti curve?

This has never actually been tested end-to-end — it's an assumption the
whole model has run on since §2. It can't be tested using this app's own
`grossPowerWPerKg`: `analysis.ts`'s `analyzeRun` *derives* that number from
GPS speed via `costOfRunning`/`costOfWalking`, so comparing it back to the
Minetti curve is circular by construction (at fixed grade, model-power *is*
speed — this exact trap already burned the first pass at the path-surface
multiplier in §12 stage 6, "second attempt"). The only real test uses
**device power** (`CourseSegment.powerWatts`, e.g. Stryd — ~109 cached runs
already have it): compute `device-power / (speed × mass)` per segment and
check whether that traces `Cr(i)` across grade, restricted to *clean*
segments (paved surface, low cumulative fatigue/impact, moving not paused)
so surface and fatigue effects — the very things Plan B is about to
fit — don't contaminate the baseline it's fit against.

Caveat to carry into the read: Stryd's own power number comes from its own
internal biomechanical model (it isn't a direct force/velocity
measurement), so a shape mismatch could mean "Stryd's grade model disagrees
with Minetti's" rather than "this athlete disagrees with Minetti's." If the
shape doesn't hold even on clean segments, the whole premise — that power
minus a few explicit slowdown factors explains pace — needs rethinking
before any regression is worth building. This is a go/no-go gate, not a
diagnostic to note and move past.

**Real-data result (2026-07-23): pass — proceed, keep raw Minetti as the
baseline.** `scripts/testMinettiPowerShape.ts` (new; reads the existing
on-disk `.strava-cache/` activities directly, no live Strava session
needed; fetches surface once per activity from Valhalla's public endpoint
directly — no `vercel dev` required, since `api/surface.ts` needs no auth
— and caches responses forever in the new gitignored `.surface-cache/`)
ran against 203 cached activities with both device power and timestamps,
restricted to paved, moving, non-paused segments in the first 35% of each
activity's elapsed time: **6186 clean segments**, comparing
`powerWatts/bodyMassKg` (bodyMassKg=70 assumed — see note below) to
`grossMetabolicPower(Cr(i), speed)` at the same observed speed and grade.

The overall level (median ratio 0.42) is exactly the kind of flat
calibration constant expected and doesn't matter on its own — Stryd's
power definition isn't metabolic W/kg, so some constant offset was always
going to be there. The shape is the real question, and in the range that
actually carries statistical weight it holds well: from −10% to +5% grade
(n=139 to 3697 per bin, and — importantly, see below — running-gait-
dominant), the ratio moves only from 0.46 to 0.42, a modest ~9% relative
drift. Re-ran at three fatigue-window settings (20%, 35%, no filter at
all) to rule out a fatigue artifact: the trend was stable across all
three, so whatever it is, it isn't the fatigue filter creating it.

**A steeper apparent decline beyond +10% grade turned out to be a gait
confound, not a Minetti/athlete mismatch — caught by adding a walk%
column to the same table.** Beyond +10% grade the ratio does drop further
(0.40 at +10%, 0.38 at +15%, down to 0.13-0.32 above +20%) — but walk
fraction rises in exact lockstep: 29% walking at +10%, 43% at +15%, 71-100%
at +20% and above. Stryd's power algorithm is built and validated for
running gait; power-hiking segments are exactly where its own accuracy is
weakest, and that's also where sample size collapses (n=4-44 above +15%
vs. thousands below +10%). So the visually dramatic steep-grade decline is
best explained by "device power is least trustworthy exactly where the
athlete is walking," not by "this athlete's uphill running economy departs
from Minetti's" — the data can't actually distinguish those two, and the
gait/sample-size pattern favors the boring explanation.

**Verdict, kept deliberately narrow: the power↔grade↔speed relationship is
monotonic, non-degenerate, and — over the well-sampled, running-dominant
core — close to the flat calibration constant the premise needs. That's
enough to proceed. It is not independent confirmation that this athlete's
absolute grade-cost shape differs from Minetti's, and a single,
walking-contaminated, device-limited power source can't provide that
confirmation.** The correct response to "the shape can't be independently
validated from this data" is to keep the published, lab-validated Minetti
curve as Stage 2's fixed baseline — not to bend it toward an uncertain
device reading. If a grade-dependent correction is added at all, it goes
in as **one candidate regressor among others, on equal footing with
surface/fatigue/impact, earning its place only if it improves the same
held-out finish-time backtest every other mechanism in this file answers
to (§12 stage 5/6's own arbiter)** — never assumed up front from this
gate alone.

**Follow-up probe, not run yet, worth it if this athlete's own grade
economy specifically becomes a live question later:** bin real device
power itself (not the ratio) and look at how speed falls off with grade
*at matched power*, comparing against `1/Cr(i)`'s shape — the same
power-held-constant slice §12 stage 6's third attempt used for the
surface question, which is less confounded than dividing two
different-unit quantities by each other (still not clean with only one
power source, which is itself the argument for defaulting to "keep
Minetti" rather than chasing this further right now).

One methodology note carried forward: `bodyMassKg` was left at the generic
default (70) rather than this athlete's real mass — it only shifts the
overall calibration constant uniformly, not the shape, so it doesn't
affect the verdict above, but the *absolute* power numbers this script
prints (not the ratio-vs-grade trend) shouldn't be read literally until
the real mass is substituted.

### Two internal channels, not one

The user's two internal factors map onto two physiologically distinct,
already-separated composition points in this codebase, not one shared
"fatigue" number:

- **Aerobic fatigue** — reduces the *power the athlete can aerobically
  sustain*. This is what `ceiling.ts`'s duration curve already represents;
  Plan B changes what drives it (see next section), not where it plugs in.
- **Accumulated impact/distance** — muscular/eccentric load degrading
  *running economy* (more speed lost for the same power) rather than the
  aerobic ceiling itself. This is a cost-side multiplier, the same slot
  `unpavedCostMultiplier` occupies, and the same mechanism §12 stage 5's
  (reverted) cumulative-exposure durability term tried on the ceiling side —
  the fix there isn't the mechanism, it's putting it on the correct side
  (cost, not ceiling) and fitting it with enough statistical power to trust
  the answer either way.

**This two-channel split is this document's interpretation of the request,
not something the user specified directly — flag if a single combined
"fatigue" term was actually intended.** It's reconciled as one log-pace
regression either way (coefficients just get attributed to different
solver composition points), so it doesn't change the regression itself,
only where each fitted number plugs in afterward.

**Important dependency: separating the two channels requires device power,
and only on segments that have it.** On a Minetti-derived-power segment
(no Stryd/footpod), power is *defined* as `Cr(grade) × speed` — so "less
aerobic power available" and "same power, less speed from worse economy"
are the same observation, perfectly confounded, no regression can tell them
apart from that segment alone. The two channels are only separable either
(a) per-segment, where real device power lets `measured cost = powerWatts /
speed` be compared to the Minetti baseline directly and isolate the economy
channel, or (b) across runs, if the fatigue-proxy and impact-proxy end up
decorrelated enough in the pooled regression to pull apart on their own —
which runs straight into the same "this athlete's real training data sits
on a diagonal" decorrelation problem §11/§12 already found hard for
exactly this reason. Concretely: **of the long (duration-filtered) runs
stage 4 fits from, how many carry `powerWatts`?** Checked against the local
`.strava-cache/` activity cache (the script-side dataset the backtest tools
already use, not necessarily identical to the browser's IndexedDB run
library, but the best real proxy on hand): of 262 cached activities, 159
are ≥1h, and **122 of those 159 (77%)** carry at least one non-null power
point. That's a real majority — the per-segment separation path is
plausible on this athlete's actual data, not just a theoretical option —
though "has some power points" isn't the same as "has continuous power
coverage on the specific long monotonic segments stage 4 needs"; worth
rechecking at the segment level once the splitter exists, not just at the
whole-activity level checked here.

Conflating these into one "fatigue" scalar would re-create exactly the
tau/durabilityDriftPerHour collinearity problem §11/§13 already diagnosed
(two things that are "functions of the same clock" can't be told apart from
one signal) — keeping them on their existing separate composition points is
what makes them separable in principle. Whether the *data* actually
separates them is an open empirical question, not a given (see
Collinearity below).

### Segmentation: monotonic-grade + constant-surface runs

Default reading of "monotonous in grade and surface type" — flag for
correction if this isn't what was meant: a segment is a maximal run of
consecutive fixed-length pipeline segments (`CourseSegment`, already
resampled to `segmentLengthM`) where:
- `gradient` stays the same sign (uphill / downhill / flat), with a small
  hysteresis band (e.g. ±1-2%) around zero so GPS/elevation noise doesn't
  shatter a genuinely flat stretch into dozens of alternating micro-segments
  — this is the same noise-vs-signal tension §5 already resolved once for
  `smoothingWindowM`/`segmentLengthM`, not a new problem;
- `surfaceUnpaved` (or the finer Valhalla category, see below) stays constant;
- not paused, and **(confirmed with the user) also breaks on a walk/run
  gait change** (speed crossing `walkMaxMs`, same convention as
  everywhere else in this codebase) even if grade and surface don't
  change — gait is its own pacing decision, already modeled separately
  (§6), and a segment spanning a mid-climb run→walk transition would mix
  two different cost regimes into one averaged speed/power reading.

Each resulting segment carries: total distance, total time (→ average
speed), average recorded device power where available (else Minetti-implied
power, clearly flagged as which), average gradient, surface category, and —
carried over from the underlying fixed-length segments, computed *before*
this aggregation step, per the user's own framing — the internal-state
features below evaluated at the segment's start (matching
`EffortTrendPoint`'s existing "value at the start of this segment"
convention).

**Minimum segment length/duration floor (confirmed with the user): ~100m
or ~30s, whichever binds first.** Roughly 2x the pipeline's own 50m
resample spacing, so a qualifying segment always spans several underlying
fixed-length points (a stable speed/power average, not 1-2 noisy points)
without discarding most short rollers on typical rolling/trail terrain the
way a stricter floor (e.g. ~250m/60s) would. Still worth checking against
the real segment-length distribution once built — this is a starting
point, not a number derived from data yet.

**Surface granularity (confirmed with the user): start with the full
Valhalla vocabulary (paved/gravel/dirt/compacted/path), not binary.** §12
stage 6 found the full vocabulary didn't beat binary paved/unpaved *under
the finish-time-backtest objective* — but that's a different objective
from Plan B's (segment-level pace variance, not downstream finish-time
prediction), and the same section's real-device-power check already found
a genuine, non-circular, granularity-specific signal (path 9-31% slower
than paved at fixed power+gradient; gravel/dirt/compacted showed no
consistent pattern). Start fine-grained and let the regression's own fit
quality decide whether categories collapse for this objective, rather than
re-importing an answer from a different one.

### Internal fatigue proxy: candidates to test, not one to assume

The user asked to look in the literature rather than pick one blind. §12's
own literature sweep (critical-power/W′-balance modeling, central vs.
peripheral fatigue, Maunder's "durability" framing) already surveyed this
ground for the whole-race fit; the candidates below are the same research
read for segment-level use, kept as a shortlist to fit and compare — the
same "build every candidate, let a real backtest arbitrate" discipline
already used for the descent-exposure bases (§12 stage 4) and the
unpaved-cost mechanism (§12 stage 6), not a new methodology:

- **Elapsed time** — what the current tau/fInf curve already assumes.
  Cheapest baseline to beat; if nothing below beats it, that's a real
  result (the current shape was right), not a failure of the exercise.
- **Cumulative supra-threshold ("hard") work, `E_hard`** — §13's own
  sharpened recommendation from the mechanistic-model second-opinion
  review: integral of (power − LT2 power) over time, clamped at 0, rather
  than wall-clock time. Directly targets the Maunder/Tiller-Millet finding
  that fade tracks relative intensity and eccentric load, not elapsed time
  per se (§12 Q2).
- **W′-balance depletion state** (Skiba bi-exponential reconstitution
  model) — the standard critical-power-literature answer to "how fatigued
  is this athlete right now," tracking a depleting/recovering anaerobic-work
  reserve rather than a monotonic clock. Standard in cycling
  power-duration modeling; not previously applied in this project. Real
  cost: needs its own recovery-time-constant fit, one more thing this
  segment library may or may not identify well.
- **Cumulative mechanical work / distance** — simplest alternative to
  elapsed time that's still monotonic but decouples from the clock when
  pace varies (a fast early section and a slow one accumulate work/distance
  differently even over the same elapsed time) — partially addresses the
  collinearity problem below, though only partially, since work and time
  are still highly correlated in practice.

Fit each candidate's own coefficient against the segment library, compare
fit quality honestly (the same way `descentMeters`/`descentImpact`/
`descentImpactSquared` were compared, not picking a favorite up front), and
report which wins — including the honest possibility that plain elapsed
time wins and the added complexity of `E_hard`/W′-balance doesn't earn its
keep on this athlete's data.

### Three landmines to design around — two already documented elsewhere in this file, one found during Stage 0

- **Non-independence / clustering (found running Stage 0).** Stage 0's
  6186 segments are not independent draws — they're autocorrelated within
  a run (consecutive 50m segments share conditions) and clustered by run.
  The Stage 0 verdict itself doesn't lean on treating them as independent
  (it rests on direction + the running-core flatness + the walk-gait
  explanation, all robust to this), but Stage 3/4's actual slowdown
  regression will: naive OLS standard errors/R² computed over
  thousands-of-segments-as-if-independent will badly overstate precision,
  and "does this coefficient earn its place" depends on honest SEs. Treat
  *run* as the clustering unit — cluster-robust standard errors, or
  aggregate to one row per (run × bin) before fitting — rather than
  reporting per-segment significance at face value. Distinct from, and
  compounds with, the collinearity landmine below (that one is
  feature-vs-feature; this one is observation-vs-observation).
- **Collinearity.** Within a single run, elapsed time, cumulative work, and
  cumulative descent-impact all rise together — §11/§13 call this out
  repeatedly as "functions of the same clock." A segment library inherits
  this at the segment level exactly as the whole-race fits did at the race
  level. The pooled *cross-run* regression is the thing that can break it,
  and only to the extent the library's runs are genuinely diverse in
  duration/intensity/terrain mix — the same duration-diversity requirement
  §11 already needed for the fInf/tau fit, now needed for a design matrix
  instead of a race-duration spread. Check the design matrix's condition
  number (or per-feature VIF) once real segments exist, before trusting any
  individual coefficient — a well-fit regression with a near-singular
  design matrix is not evidence the mechanism is real.
- **Transfer from training runs to ultras.** §12 stage 6's third attempt
  found the momentary power-vs-speed relationship measured on ordinary
  training runs "doesn't capture what a 15-25 hour technical ultra actually
  costs" — fresh legs and familiar local trails understate what
  multi-hour accumulated fatigue and technical/night terrain actually do.
  This library is mostly short training runs plus a handful of long races
  (the same imbalance §12 stage 1 had to filter for the pooled fits) — a
  segment regression pooled naively across all of it will be dominated by
  short-run segments and will describe *training-run* slowdown, not
  *ultra* slowdown, exactly where the fatigue/impact terms matter most.
  Plan: fit **surface** from the full library (external, physically
  present regardless of run length or fatigue state — no reason to expect
  it not to transfer), but restrict the **fatigue/impact** terms to
  long-enough runs specifically, mirroring `DURABILITY_MIN_DURATION_S`'s
  existing 1-hour bar in `suggestRuns.ts`/`RunLibraryPanel.tsx` rather than
  inventing a new threshold from scratch.

One more honest framing carried over from §12 stage 6: this athlete's own
recorded effort fraction on unpaved terrain is flat-or-slightly-negative,
not elevated — they don't push harder there, they just move slower. That
means surface behaves partly as an observed *pacing choice* (footing,
navigation caution) as much as a pure metabolic-cost multiplier. Worth
keeping in mind when interpreting a fitted surface coefficient: it's "how
much slower this athlete goes," not necessarily "how much more this terrain
costs metabolically" — the distinction doesn't change where the multiplier
plugs into `solver.ts` (it's already specified as a pace/cost effect, not a
claimed metabolic mechanism), but it does matter for how confidently a
number like "1.8x on unpaved" gets described anywhere user-facing.

### Proposed staged build order

1. **Stage 0 gate above — done (2026-07-23).** Real device power vs.
   Minetti shape, clean segments only: pass (see result above) — proceed
   with raw Minetti as Stage 2's fixed baseline; a grade-dependent
   correction is at most a candidate regressor to test later, not a
   correction applied up front.
2. **Segmentation + feature extraction — done (2026-07-23).**
   `src/model/monotonicSegments.ts`'s `buildMonotonicSegments` splits a
   course's fixed-length `CourseSegment[]` into monotonic-grade
   (hysteresis-banded sign, per the confirmed design)/constant-surface/
   constant-gait runs, always breaking (and excluding) at a paused or
   untimed segment. Per run: distance, time, avg speed/gradient, surface
   category, gait, average measured (device) and Minetti-implied power/kg,
   and — evaluated *before* the run's own contribution, matching
   `EffortTrendPoint`'s convention — both internal-fatigue channels from
   §14's "two channels, not one" design:
   - **Aerobic-fatigue candidates** (ceiling-side): cumulative elapsed
     hours, cumulative distance, cumulative Minetti net work, and
     cumulative supra-LT2 "hard" work (opt-in via `ceilingParams`; W′-
     balance deliberately deferred, per §14's own note that it needs its
     own recovery-time-constant fit).
   - **Impact/muscular-fatigue candidates** (cost-side, added after the
     user flagged this field was still missing): four parallel readings,
     not three — the three descent-exposure bases already validated and
     shipped for the whole-race fits (cumulative descent meters,
     descent×speed, descent×speed²), computed via `descentImpact.ts`'s
     `descentStepForSegment` (reused, not reimplemented a fourth time,
     threading `previousElevation` across every segment including pauses,
     exactly matching that function's existing contract) — **plus a
     fourth, independently-sourced reading recovered when the user asked
     whether it had been carried over: `runningImpact.ts`'s "running
     impact" score (§12 stage 4's "Follow-up"), reverse-engineered against
     an athlete-facing app metric from real (distance, elevation, score)
     tuples, not the same hypothesis as the speed-weighted descent bases
     (distance + Minetti hill-surcharge vs. speed-weighted descent).**
     Accumulated incrementally by calling that module's own exported
     `hillSurchargeKm()` on each single segment rather than re-slicing the
     whole course per point (`hillSurchargeKm` has no "must start at
     course index 0" restriction, unlike `runningImpact()` itself, which
     is what makes the incremental form safe). One documented, expected-
     negligible divergence from that module's original validated usage:
     its distance term normally reads a course's raw `cumulativeDistance3D`
     (including whatever drift a paused segment accumulates), but this
     reuses the already-tracked moving-distance-only accumulator instead —
     a "paused" segment is classified that way precisely because its own
     distance is already near zero, so the practical difference should be
     tiny, but it isn't literally identical.

   `surfaceExposure.ts`'s `attachSurfaceData` was extended in the same pass
   to also set the new `CourseSegment.surfaceCategory` (the full Valhalla
   vocabulary — paved/gravel/dirt/compacted/path/other — confirmed above),
   alongside the existing binary `surfaceUnpaved` it already fed
   `unpavedCostMultiplier`; both fields now come from one lookup, so they
   can never disagree with each other. Verified with 17 synthetic-course
   tests (`monotonicSegments.test.ts`) before touching real data — grade/
   surface/gait boundary triggers, pause/untimed exclusion, the floor's
   OR-logic in both directions, cumulative-at-start correctness (all four
   channels), the `ceilingParams`/`bodyMassKg` opt-in gating, elevation
   continuity across a pause (a paused segment's own elevation drift must
   update the running "previous elevation" state without itself counting
   as descent — caught by a dedicated test after the general course-builder
   test helper turned out to have an off-by-one in when it stamped each
   segment's elevation, fixed before it could produce a silently-wrong
   expected value in the new descent tests), and the running-impact
   accumulation cross-checked directly against `hillSurchargeKm()` called
   on the equivalent course prefix (not just a hand-rederived formula).

   **Real-data sanity check** (`scripts/buildSegmentLibrarySample.ts`,
   offline — reuses Stage 0's `.surface-cache/`, no new Valhalla calls):
   203 activities → **8824 monotonic segments** (avg 43.5/activity).
   Distance p10/p50/p90 = 82/149/540m, duration p10/p50/p90 = 36/69/208s —
   comfortably above the 100m/30s floor at the median, not a pile-up of
   marginal segments. The floor itself drops **34.3%** of raw candidate
   runs (13,423 → 8,824) — a real, meaningful filter, not a no-op, but not
   so aggressive it's discarding most of the library either. All 5 surface
   categories are well-populated (gravel 42%, paved 27%, dirt 14%,
   compacted 11%, path 7% — even the smallest, path, has 619 segments).
   Gait split 72.5% run / 27.5% walk. Cumulative descent exposure reaches
   plausible, non-degenerate values across the library (max
   `cumulativeDescentMAtStart` seen: 4158m) — a sanity check only, not a
   per-activity summary (see the run-of-origin gap below).

   **Two things carried forward, not fixed now:**
   - **Segment output has no run-of-origin field.** `MonotonicSegment` only
     carries `startIndex`/`endIndex` *within* the activity it was built
     from; assembling a cross-run library (Stage 3/4) must tag each
     segment with its source run's id at that assembly step — needed
     specifically for this session's own clustering landmine (treat *run*
     as the clustering unit for cluster-robust SEs / per-run aggregation),
     which is impossible to retrofit onto an already-flattened segment
     list. Do this first when Stage 3/4 assembles the real library, not
     as an afterthought.
   - **The real-data check's "100% measured-power coverage" is a selection
     artifact, not a population statistic, and it cannot yet answer the
     two-channel question Stage 0 raised.** `.surface-cache/` only holds
     activities Stage 0 already pre-filtered to `hasPower && hasTime`, so
     this sample is selection-biased toward power-having, generally
     shorter activities. The number that actually matters for Stage 0's
     "is the two-channel split realizable?" question — device-power
     coverage on the duration-filtered *long* runs specifically, at
     segment granularity — is still unmeasured; don't read this 100% as
     evidence either way.
   - **Nit, intentional, worth remembering:** `gradeSignWithHysteresis`
     carries the previous sign through the dead zone, so a genuine
     sustained flat plateau immediately following a climb (with no gait or
     surface change to force a break) merges into that climb, blending its
     `avgGradient`. This is the confirmed, plain reading of "monotonic in
     grade" and the tests lock it in on purpose — flagged here so a future
     grade-bin residual oddity gets recognized rather than re-debugged from
     scratch.
3. **Surface regression across the full library — done (2026-07-23),
   and the real conclusion is not the one the first pass reached.**
   `src/model/segmentLibrary.ts`'s `buildSegmentLibrary` tags every
   monotonic segment with its source run's id (the gap Stage 2 flagged),
   feeding `src/model/surfaceCostAnalysis.ts`'s `buildSurfaceCostTable` /
   `summarizeAcrossGradeBins` — a grade-bin × surface-category table (not
   a single collapsed mean) comparing device-power-implied log-speed
   residuals, restricted to running gait by default. Both built to avoid
   the grade/gait confound directly: tabulating this athlete's real data
   first (before writing any fitting code) showed path averages ~10% grade
   vs. paved's ~3%, and is 53% walked vs. paved's 20% — exactly the
   confound that would make a single per-category mean blend "this terrain
   is slower" with "this terrain's segments happen to be steeper/more
   often walked." Verified with 10 synthetic tests (recovering an injected
   multiplier within one grade bin at matched power; correctly reporting
   `null`, not a spurious number, when a category never overlaps paved in
   any bin; run-count vs. segment-count; gait/power/surface filtering;
   weighted pooling across bins).

   **First real-data pass: near-null.** Across 8824 segments/203 runs,
   running-gait-only, the paved-relative implied cost multiplier came back
   close to 1.0 for every category (gravel 1.012, dirt 1.030, compacted
   1.020, path 0.999) — in sharp contrast to both the shipped whole-race
   `unpavedCostMultiplier` (~1.8-1.9x) and §12 stage 6's own earlier
   real-power finding (path 9-31% slower at matched power+gradient).

   **That near-null turned out to be an artifact of the instrument, not
   evidence of no effect — caught before writing it up, not after.**
   The residual this table computes reduces algebraically to comparing
   *device power* at matched speed+grade across surfaces (log(speed) −
   log(power/cost(grade)), held at fixed grade, is a comparison of
   speed-per-watt). Stryd's own power estimate is substantially derived
   from speed and grade in the first place — so if it doesn't independently
   respond to surface roughness (which a footpod, lacking any way to sense
   trail technicality, has no obvious reason to), the whole comparison is
   structurally blind, and a near-1.0 result reflects what the instrument
   *can* report, not what's physically happening. Checked directly, not
   assumed: `scripts/testStrydSurfaceSensitivity.ts` bins running segments
   by (grade, speed) — not grade alone, since this specifically asks "at
   the same pace and grade" — and compares mean device power across
   surfaces within each matched cell. Result: **1.01-1.03x across all four
   categories** — device power barely responds to surface at all when pace
   and grade are truly held fixed. The instrument is blind. This also
   retroactively explains why it disagreed with §12 stage 6's earlier
   device-power finding: both analyses used the same blind instrument,
   just with different (and apparently inconsistent) binning/confound
   handling — neither number was trustworthy, which is why they disagreed,
   not because one used a better method than the other.

   **Heart rate — not derived from speed or grade the way Stryd's power
   is — was checked next as a genuinely independent signal, and it found a
   real effect.** `scripts/testHrBySurface.ts` compares HR at matched
   (grade, speed) cells across surfaces, restricted to the early ~65% of
   each activity (same convention as `hrCalibration.ts`, to control
   cardiac drift). Pooled across all runs: gravel +4.7bpm, dirt +5.4bpm,
   compacted +6.3bpm, path +8.7bpm vs. paved, at matched pace and grade —
   real, orderly, and roughly tracking the terrain-difficulty ordering
   already found elsewhere in this project.

   **That pooled number has its own confound, caught before trusting it:
   road-run days vs. trail-run days, not just road vs. trail terrain.**
   Pooling matched cells across every activity compares HR from
   road-running days against HR from trail-running days — and day-to-day
   HR baseline swings 5-10bpm from heat, hydration, sleep, and cumulative
   fatigue, independent of surface, in a direction (trail/mountain days
   plausibly hotter/longer/more fatigued) that could account for much of
   the pooled effect. The same "pooled regression reflects cross-race
   differences, not the thing being fit" lesson §11's tau fit already
   required (pooling per-race squared slopes, not raw pooled regression)
   — applied here to HR instead of pacing slope. **The discriminating
   check: compare paved vs. each category only using cells from the SAME
   run (same day, same physiology), then pool those within-run
   comparisons.** There was enough mixed-surface data to run this for
   real (most of this athlete's runs aren't single-surface): gravel
   +2.5bpm (279 comparisons), dirt +3.3bpm (124), compacted +3.6bpm (105),
   path +8.3bpm (29) — **the ordering survives, and path's effect is
   essentially unchanged (+8.3 vs. the pooled +8.7)**, while gravel/dirt/
   compacted shrink by roughly half, meaning the pooled cross-run version
   *was* inflating those three via the day-level confound, but not
   inventing the effect outright — a real, if smaller, cost survives the
   correction for all four categories.

   **Net conclusion, and what it does (and doesn't) license:** this
   athlete really does appear to work harder — a genuine physiological
   cost, not just slower pacing choice — on rougher terrain at matched
   pace and grade, with path the largest and most robust effect and
   gravel/dirt/compacted smaller. Device power (Stryd) cannot be used to
   settle this question either way, which also means neither this
   session's near-null nor §12 stage 6's earlier 9-31% number should be
   trusted going forward. **This does NOT yet license a specific cost
   multiplier**: converting bpm into an effort-fraction or cost multiplier
   needs `hrCalibration.ts`'s own HR-to-effort fit, already documented
   there as R²=0.24 (weak) for this athlete — the bpm numbers are a real,
   ordered signal, not a precise multiplier to plug into `ceiling.ts` or
   `solver.ts`. **One caveat not yet checked:** HR lags true effort by
   ~20-45s (established in §11's own HR-calibration work); at ~50m/15-20s
   segments, a segment's HR partly reflects the preceding 1-3 segments'
   effort, and path — the steepest, most clustered category — is
   disproportionately likely to follow a climb, which could inflate
   exactly the category showing the largest effect. Not resolved here;
   flagged as an open gap before this result is leaned on further.

   **Where this leaves the shipped 1.8x `unpavedCostMultiplier`:** neither
   confirmed nor replaced by this stage. A real, ordered, within-run-
   robust surface-cost signal now exists (unlike before, when the only
   real-power-based finding was itself confounded) — that's new evidence
   the mechanism might be real, not proof of its exact magnitude. Any
   future attempt to convert this into a model term must go through
   Stage 5's held-out finish-time backtest, the same arbiter every other
   mechanism in this file answers to, not be adopted directly from a
   segment-level HR diagnostic.
4. **Fatigue/impact regression across the duration-filtered long-run
   subset — done (2026-07-23), and the effective sample size turned out to
   be much smaller than the segment library's own size implies.** Before
   writing any regression, checked the actual candidate pool: of 159
   cached activities ≥1h (`suggestRuns.ts`'s own `DURABILITY_MIN_DURATION_S`
   bar, not a new threshold), 122 also have device power — but device
   power is irrelevant here (this diagnostic runs on GPS-derived
   `grossPowerWPerKg`, the same basis `analysis.ts` already uses
   everywhere else, not Stryd). The real constraint is different: fatigue
   and impact accumulation are *per-run trajectories*, monotonic within a
   run, so slicing 159 long runs into thousands of monotonic segments
   doesn't create thousands of independent fatigue observations — it
   creates one early/late contrast per run, measured more precisely. That
   makes this stage closer to §12/§13's own within-race diagnostic than to
   a fresh segment-level regression, and its honest sample size is however
   many runs actually produce a usable diagnostic point, not the segment
   count.

   Extended `src/model/withinRaceDescentDiagnostic.ts` (the existing
   early/late-window residual-correlation machinery, unchanged in its own
   design) with the two aerobic-fatigue-clock candidates the shortlist
   hadn't tested yet — early-window cumulative Minetti net locomotion work
   and cumulative supra-LT2 "hard" work, both per km of the early window —
   correlated against the *same* late-window residual outcome the existing
   three descent bases and the running-impact score already use. The
   underlying cost/hard-work formula was pulled out of
   `monotonicSegments.ts` into a new shared primitive,
   `src/model/workAccumulation.ts` (`workStepForSegment` plus two
   whole-array reducers), mirroring `descentImpact.ts`'s own
   step-function-plus-reducer shape — `monotonicSegments.ts` now calls
   into it rather than computing the same formula inline a second time.
   17 new synthetic tests (10 for the new module, plus `monotonicSegments`
   and `segmentLibrary`'s existing 20 tests confirmed byte-identical after
   the refactor); 2 new within-race-diagnostic tests (a wiring
   cross-check against calling the reducers directly on the same early
   slice, and confirming the null-control race reads near-zero for these
   two candidates too, same as the four existing ones).

   **Real-data run** (`scripts/fitFatigueClockDiagnostic.ts`, offline, no
   surface cache needed): of 159 long-enough activities, only **16**
   cleared every diagnostic gate (a real single-race tau fit, and a late
   window with both enough points and enough of its own elapsed time) —
   confirming the "N is runs, not segments" concern was not hypothetical.
   Six-candidate correlation table, all against the same late-window
   residual:

   | predictor | r |
   |---|---|
   | early descent (m/km) | −0.206 |
   | early descent impact (speed-weighted) | −0.211 |
   | early descent impact (speed²-weighted) | −0.218 |
   | early running-impact score | +0.189 |
   | early cumulative net work | +0.112 |
   | early cumulative hard work | +0.194 |

   None of these clear even a loose significance bar at n=16 (roughly
   ±0.5 needed). Two things worth noting about this table rather than
   just the null result itself: **the descent-impact number (−0.211)
   reproduces §12 stage 4's own earlier finding at the same sample size
   (−0.21 at n=16) almost exactly** — a real cross-check that this
   session's independently-rebuilt segment/work pipeline agrees with the
   already-shipped one, not a new discovery. And **net/hard work carry a
   confound the other four don't**: both are Minetti-derived from the
   same GPS speed the residual's own numerator is built from, so an
   ordinary negative-split pacing choice (nothing pathological) mechanically
   produces both a higher early-work number and a more negative late
   residual — a positive-and-weak reading here is consistent with either
   "no real cumulative-work fatigue effect" or "too little signal at n=16
   to separate the effect from the pacing-choice artifact," and this
   diagnostic cannot tell those apart.

   **Conclusion, matching Stage 3's own discipline: no candidate is
   crowned a winner here.** At n=16, every candidate reads as noise-level.
   This does not mean none of these mechanisms are real — it means a
   within-run correlation at this sample size cannot arbitrate between
   them, the same conclusion Stage 3 reached for the surface cost
   multiplier's exact magnitude. Stage 6's held-out finish-time backtest,
   not this table, decides whether any of these six candidates earns a
   place in `ceiling.ts` in place of (or alongside) tau.
5. **The genuine linear-combination fit — done (2026-07-23).** Asked the
   user directly what a real "Stage 5" should test, since running the
   three untested Stage-4 candidates through the existing single-basis
   `durabilityDriftPerDescentUnit` backtest one at a time would only
   extend a bolt-on-correction pattern already used for the three descent
   bases, never actually deliver the linear-combination-of-slowdown-
   factors fit Plan B was originally scoped around. The user asked for
   exactly that, scoped down to one term per category at a time (one
   aerobic-fade clock, one impact/muscular-fade term, plus surface),
   fit *jointly* rather than sequentially, and pointed out the segment
   library (8824 segments, not 16 runs) should give this real degrees of
   freedom.

   **One design correction before writing any code, courtesy of a second
   opinion:** the natural-seeming choice was to make heart rate the
   dependent variable, reusing Stage 3's one validated non-blind
   instrument. Wrong call, caught before building — Stage 3's instrument-
   blindness problem was specific to a *power-residual* framing (device/
   GPS power is nearly tautological with speed+grade), not a property of
   pace itself. Pace is exactly what the solver predicts and exactly what
   a held-out finish-time backtest scores, "athlete slows on gravel" is
   directly observable in speed without needing HR as a proxy, and fitting
   HR would have forced converting coefficients back through
   `hrCalibration.ts`'s own weak R²=0.24 map before they meant anything in
   pace/cost units. Outcome is grade-adjusted pace instead: log(speed) +
   log(Minetti running cost at that segment's own grade) -- a GAP-style
   quantity, Stage-0-validated, with no instrument-blindness detour
   needed. HR remains an optional validation aside, not a dependent
   variable, anywhere in this fit.

   Built `src/model/linearSolve.ts` (this project's first general dense
   linear-algebra primitive — Gauss-Jordan solve, weighted least squares,
   and per-column Variance Inflation Factors; 11 synthetic tests) and
   `src/model/jointSlowdownFit.ts` on top of it: surface category (one
   dummy per category actually present in the data, vs. a paved
   reference — a category absent from a given slice, e.g. no "other"
   segments, must NOT get an all-zero dummy column, or the design goes
   singular for a reason that has nothing to do with real collinearity;
   caught by a failing synthetic test before it could bite on a smaller
   real-data slice), one chosen aerobic-fade-clock term, and one chosen
   impact term — all fit **jointly**, not sequentially, via WITHIN-RUN
   fixed effects (each run's own segments de-meaned before pooling,
   restricted to running gait so voluntary walk breaks don't get absorbed
   into the fatigue-clock coefficient — same "compare a run to itself"
   discipline as Stage 3/4, and specifically the fix for the bolt-on
   pattern's blind spot: a run that's simultaneously hard-early and
   descending-fast-early no longer lets one term's coefficient silently
   absorb variance that belongs to the other).

   **Second opinion caught a real bug in the first version before it was
   trusted: grade itself wasn't a regressor, only implicitly divided out
   via the Minetti cost ratio.** Within a run, surface and grade are
   correlated (Stage 3's own real-data check: path segments average
   ~10% grade vs. paved's ~3%) — so any gap between Minetti's assumed
   grade-pace shape and this athlete's real one lands disproportionately
   on whichever surface category happens to run steepest, and gets
   misread as a surface effect. Confirmed as a real, not hypothetical,
   problem: the first version's surface coefficients were stable across
   all twelve clock/impact combinations (which only proves surface is
   orthogonal to *clock/impact*, not to grade — an identical confound
   affecting all twelve specs equally can't show up as instability
   between them) and its within-run R² was only 0.03, meaning 97% of
   within-run pace variance was left on the table for a grade-correlated
   residual to hide in. Fixed by adding `grade` and `grade²` as explicit
   control regressors, fit jointly with everything else — caught by a new
   synthetic test first (surface and grade deliberately correlated, a
   real grade² effect injected, confirms the slowdown lands on the grade
   control rather than leaking into the surface dummy) before re-running
   on real data. 9 synthetic tests total: the grade-confound test above,
   recovers an injected surface offset / clock coefficient / impact
   coefficient in isolation, flags a high VIF when clock and impact are
   constructed near-collinear, returns null with no within-run variance,
   excludes walk-gait and undefined-surface segments, and excludes the
   hard-work basis specifically when `cumulativeHardWorkJPerKgAtStart` is
   null.

   **Real-data run, grade-controlled** (`scripts/fitJointSlowdownModel.ts`,
   offline, reuses `.surface-cache/`): all 3 aerobic-clock × 4 impact-basis
   combinations (12 total), 8824 segments / 203 runs / 6400 rows surviving
   the running-gait + known-surface filter. Adding grade/grade² moved
   within-run R² from 0.03 to **0.67–0.68** — confirming the suspicion
   directly: grade alone explains the large majority of within-run pace
   variance that the raw Minetti-ratio outcome wasn't fully capturing.

   **Surface: still robust, real, and low-VIF — but roughly HALVED once
   grade is properly controlled for.** Stable across all twelve
   combinations again (VIF 1.1–1.4, same as before), but smaller: gravel
   ≈ −0.019 (was −0.050), dirt ≈ −0.027 (was −0.046), compacted ≈ −0.027
   to −0.029 (was −0.053 to −0.057), path ≈ −0.10 log-GAP (was −0.22,
   ≈ e^−0.10 ≈ 0.90× pace — a ~10% grade-adjusted slowdown vs. paved, not
   ~20%). The ordering survives (path largest, then compacted/dirt, then
   gravel smallest) and the magnitude is now much closer to Stage 3's
   within-run HR finding (path +8.3bpm, the others roughly half that) —
   which is exactly what should happen once a spurious grade-driven
   inflation is removed, some corroboration that the corrected number,
   not the original one, is closer to real. **Caveat unchanged from
   before, still real:** this is pace, not directly metabolic cost — it
   cannot distinguish "the terrain costs more" from "the athlete
   deliberately runs more cautiously on technical footing," the same
   cost-vs-choice ambiguity every pace-based measure in this project
   carries. For a *pacing predictor* that ambiguity doesn't matter (the
   solver only needs to predict pace, not explain why it changes) — but
   it means this number should be described as "how much slower this
   athlete actually runs on X terrain," not "X terrain's metabolic cost,"
   and it should be read as a candidate magnitude carried into Stage 6,
   not a settled multiplier.

   **Aerobic-fade clock vs. impact: the collinearity risk materialized,
   mostly.** VIF on the clock/impact pair ranges from a well-separated
   ~1.0–2.0 (every `hardWork` combination, and the three
   `descentImpactSquared` combinations) up to ~9 (`elapsedHours`/`netWork`
   against the three descent bases) to a completely unusable 44–408
   (`elapsedHours`+`runningImpact`, `netWork`+`runningImpact` — these two
   terms are essentially measuring the same thing within a run and can't
   be separated at all). Where VIF is low enough to trust a coefficient,
   the coefficient itself is negligible: `hardWork`'s own coefficient is
   ~1–2×10⁻⁶ against every impact basis, indistinguishable from zero —
   clean because both terms are genuinely uncorrelated *and* both are
   close to no-effect in this data, not clean because a real signal
   survived. These VIFs and near-zero coefficients are essentially
   unchanged by adding the grade control (e.g. `hardWork`+`descentMeters`
   was VIF≈1.01 before and after) — the grade confound was specific to
   the surface term, not the clock/impact identification problem. **Net:
   more segments (8824 vs. Stage 4's 16 run-level points) sharpened the
   surface estimate exactly as the user expected, but did not resolve the
   clock-vs-impact identification problem** — that problem is structural
   (both accumulate ~monotonically within a run) and isn't fixed by
   segment count or by controlling for grade, confirming the advisor's
   distinction between "3 terms segment-rich, 1 still run-count-limited"
   rather than reversing Stage 4's conclusion.

   **What this does and doesn't license:** a candidate, well-cross-
   validated surface multiplier now exists, ready to carry into Stage 6's
   held-out backtest as a real ceiling/cost term. The aerobic-fade and
   impact channels still have no candidate coefficient worth trusting —
   this in-sample joint fit, like every one before it in this project, is
   not the arbiter of that; Stage 6 is.
6. **Held-out backtest — done (2026-07-23). First pass looked like a win;
   a negative control caught that it wasn't one.**
   Extended `analysis.ts`/`solver.ts` with an optional
   `surfaceCostMultipliers` field (keyed by `SurfaceCategory`, taking
   priority over the existing binary `unpavedCostMultiplier` when a
   segment's own category has an entry, otherwise falling back to the
   old binary logic unchanged) — 8 new synthetic tests confirm priority,
   fallback, and byte-for-byte no-op when omitted. This is what makes
   Stage 5's *per-category* coefficients pluggable into the real solver
   at all, instead of collapsing them into one blended binary number.

   Built `scripts/backtestSurfaceMultiplier.ts`, entirely OFFLINE (no live
   server or Strava session — every activity's GPS points and surface
   edges were already cached locally by Stages 0/3, unlike
   `backtestFinishTime.ts`'s single-target manual design). Scoped to the
   primary comparison only (baseline vs. baseline + Stage 5's fitted
   per-category surface term), per this section's own note above — did
   NOT run all twelve Stage 5 clock/impact combinations through the
   backtest to pick a winner, which would overfit the arbiter itself. A
   secondary fatigue candidate was considered and dropped: it would need
   a genuinely new continuously-accumulating cost-side mechanism in
   `solver.ts` that doesn't exist yet, to test a term Stage 5 already
   found negligible (~10⁻⁶) — not worth building plumbing for.

   **Runtime forced a real design change, caught by calibration before
   committing to a design:** `fitTauFInfWithSupportGate`'s grid search
   scales with training-pool size — ~12s at 24 training races, ~75–80s
   once the pool reaches this athlete's full ~200 cached activities (the
   joint surface fit itself is fast throughout, ~20–50ms, confirming the
   cost is entirely in the tau/fInf search, not Stage 5's own machinery).
   Full leave-one-out across ~200+ activities would have taken hours.
   Switched to k-fold with 20 evenly-*spaced* (not randomly sampled —
   deterministic, reproducible) target activities, each still trained
   against its own full ~200-run pool minus itself.

   **A real bug, caught before trusting a first result:** the first run
   reported *identical* errors for both candidates. Cause:
   `candidate.name.includes("surface")` was used to decide whether to
   apply the surface multiplier — but the baseline candidate's own
   display name, `"baseline (no surface term)"`, also contains the
   substring "surface", so both candidates silently got the adjustment.
   Fixed with an explicit `applySurface: boolean` field instead of
   string-matching a display label; confirmed the fix by rerunning a
   single fold and seeing the two candidates diverge (20.10% vs. 17.88%)
   before trusting the full run.

   **Result, 20 held-out folds across this athlete's cached activity
   library** (per the earlier scoping choice: any cached activity with
   usable timestamps, not races specifically):

   | candidate | mean \|err%\| | median \|err%\| | mean signed err% |
   |---|---|---|---|
   | baseline (no surface term) | 21.91% | 22.94% | −21.91% |
   | baseline + fitted per-category surface | 20.76% | 21.99% | −20.76% |

   The surface term improved both the mean and median absolute error
   (~1.1–1.0 percentage points, a ~5% relative improvement) and moved the
   signed error in the *expected* direction: both candidates systematically
   under-predict finish time (negative signed error — the model without a
   surface cost thinks this athlete is faster than they actually are), and
   adding the surface cost shrank that gap rather than overcorrecting past
   it or widening it. Read in isolation, this looked like the first result
   in Plan B (or in this codebase's surface-cost work generally) to
   validate a surface term against something the model didn't see during
   fitting, rather than an in-sample residual or correlation.

   **It wasn't — caught by a second opinion before the claim was
   trusted.** The tell was hiding in the numbers already reported:
   mean\|err%\| and \|mean signed err%\| were IDENTICAL to two decimal
   places for both candidates (21.91/−21.91 and 20.76/−20.76). That
   equality is only possible if every single fold erred in the same
   direction — this athlete's finish time was under-predicted in all 20
   folds, with no exceptions. Since every fitted surface multiplier is
   >1 (uniformly slows predictions down), pushing predictions slower
   against a population that is *always* too fast will improve the mean-
   error metric regardless of whether the slowdown is aimed at the right
   terrain. "Surface improved held-out error" was consistent with two
   very different explanations — a real, terrain-specific cost, or "any
   uniform slowdown would have done the same" — and the backtest as first
   run could not tell them apart.

   **The discriminating check: a surface-blind negative control.** Added
   a third candidate — the same aggregate slowdown magnitude as the real
   per-category fit (the distance-weighted average of that fold's fitted
   multipliers over the target's own segments), but applied UNIFORMLY to
   every segment regardless of which terrain it's actually on. If the
   real per-category term is doing more than a blind nudge, it should beat
   this control. Result, same 20 folds:

   | candidate | mean \|err%\| | median \|err%\| | mean signed err% |
   |---|---|---|---|
   | baseline (no surface term) | 21.91% | 22.94% | −21.91% |
   | baseline + fitted per-category surface | 20.76% | 21.99% | −20.76% |
   | baseline + surface-blind uniform multiplier (control) | 20.78% | 22.00% | −20.78% |

   The per-category term and the blind control are indistinguishable
   (20.76% vs. 20.78% mean, 21.99% vs. 22.00% median — a 0.02-point gap,
   noise). **The entire "surface improves prediction" result is explained
   by this population being uniformly too-fast-predicted, not by the
   per-category targeting actually being correct.** A surface-blind nudge
   of the same size does exactly as well.

   **Read the absolute error level in context, and read that context as
   the reason the control was necessary, not just a footnote:** this
   backtest's population — any cached activity with usable data, per this
   session's own explicit scoping choice — includes ordinary training
   runs (easy jogs, intervals, tempo efforts), which the solver's own
   model (predict the fastest *sustainable* pace for the whole course)
   was never built to predict well; an easy recovery run isn't paced
   anywhere near its own feasibility limit, so the model overpredicts its
   speed almost by construction. That's exactly the uniform bias that
   makes ANY slowdown look like an improvement, and exactly why a blind
   control was the load-bearing check here, not an optional extra.

   **Attempted discriminating check: does the tie survive on the
   sustained-effort (≥~2h, fittable fade curve) subset specifically?**
   ("Race-only" overstates this filter — it's a proxy for races, not a
   race flag.) A pure population-bias story predicts the uniform under-
   prediction should mostly disappear here, since these runs — unlike
   easy training jogs — are at least closer to the model's own
   sustainable-effort assumption. No new heuristic needed: Stage 4's own
   `buildWithinRaceDiagnosticPoint` already gates on exactly this
   (a real single-race tau fit succeeds, late window has enough points
   *and* enough elapsed time) — reusing it to restrict this backtest's
   TARGET set (training pool stays full) needed nothing invented. Only 9
   of 203 cached activities clear that gate (smaller than Stage 4's ~16 —
   a slightly different population/filter combination, not a discrepancy
   worth chasing further at this n). Result:

   | candidate | mean \|err%\| | median \|err%\| | mean signed err% |
   |---|---|---|---|
   | baseline (no surface term) | 23.47% | 24.93% | −23.47% |
   | baseline + fitted per-category surface | 21.51% | 23.14% | −21.51% |
   | baseline + surface-blind uniform multiplier (control) | 21.46% | 22.95% | −21.46% |

   **The bias didn't disappear — which points at a different, more
   fundamental cause than "training runs vs. races."** Every one of these
   9 sustained-effort runs is *still* under-predicted with no exceptions.
   That's a clue, not a dead end: a uniform, one-directional ~22-23% error
   across BOTH populations, training and sustained-effort alike, is a
   global-scale symptom, not a terrain one. Two concrete causes were never
   ruled out: (1) every fold ran on `DEFAULT_FORM_INPUTS`'s generic
   `vo2MaxMlPerKgPerMin: 50` / `bodyMassKg: 70` — `fitTauFInfWithSupportGate`
   only fits `fInf`/`tauMin` per fold, never this athlete's own actual
   VO2max or mass, and VO2max scales predicted power (hence predicted
   pace) directly enough that a real value meaningfully below 50 would by
   itself produce a bias of about this size and direction; (2)
   `findSustainableTheta` predicts the *theoretical* fastest sustainable
   pace, and any real athlete — even racing — paces with some margin
   below their own theoretical limit, which is also a uniform, one-
   directional gap no amount of surface/clock/impact tuning can close.

   **Why this changes what the tie means:** against a baseline that reads
   ~22% fast on *every* run regardless of terrain, any multiplier > 1
   improves the metric almost by construction — correct per-terrain
   targeting and a same-sized blind nudge are close to indistinguishable
   whenever one global bias this large dominates. The tie is therefore
   **inconclusive for the surface term specifically, not evidence against
   it**: this backtest, run against an uncalibrated baseline, is
   structurally unable to see a modest, correctly-targeted effect once a
   much larger uniform bias is already present. Concluding "surface
   doesn't help" from this result would be the same category of mistake
   this stage already caught once (declaring a true effect from a
   confounded win) — just pointed the other direction.

   **Tested the uncalibrated-baseline hypothesis directly, with this
   athlete's real VO2max and body mass instead of
   `DEFAULT_FORM_INPUTS`'s generic 50/70 — and it didn't fix the bias. If
   anything, it got worse.** Also fixed a real gap the swap surfaced:
   `--bodyMassKg` had only ever been wired into `buildSegmentLibrary`'s
   `avgMeasuredPowerWPerKg` (a field `jointSlowdownFit`'s own outcome
   variable never uses), not into `commonInputs.bodyMassKg`, the field
   that actually feeds `analyzeRun`/`findSustainableTheta` — fixed so the
   CLI flag does what it claims. Sustained-effort subset, same 9 runs:

   | candidate | mean \|err%\| | median \|err%\| | mean signed err% |
   |---|---|---|---|
   | baseline (athlete's VO2max and mass) | 25.66% | 29.31% | −25.66% |
   | baseline + fitted per-category surface | 23.66% | 26.82% | −23.66% |
   | baseline + surface-blind uniform multiplier (control) | 23.64% | 26.63% | −23.64% |

   Worse than the generic-default run (−23.47% → −25.66%), not better, and
   the per-category-vs-blind tie is unchanged (23.66% vs. 23.64%). This
   makes complete mechanical sense once traced through: raising VO2max
   raises `maxAerobicPower`/`ceilingPower` directly, which raises the
   predicted sustainable pace at any given theta — i.e. predicts an even
   *faster*, even further from actual, finish time. The direction here
   isn't a bug; it's confirmation that VO2max is doing exactly what it
   should in the model, while also ruling out "wrong VO2max/mass" as the
   uniform bias's actual cause.

   **Revises last update's leading hypothesis: the uniform under-
   prediction is not primarily an uncalibrated-physiology artifact.**
   Correcting VO2max/mass toward this athlete's real (higher) values moved
   predictions further from actual, not closer — so whatever's producing
   the ~23-26% gap isn't "the ceiling is calibrated too low." The other
   mechanism flagged earlier — `findSustainableTheta` predicts the
   *theoretical* fastest sustainable pace, and any real athlete, racing or
   training, executes with some margin below that theoretical limit for
   reasons the model has no term for (conservative pacing, fueling
   stops, technical caution, motivation) — is now the better-supported
   explanation, since it would produce exactly this kind of large,
   parameter-insensitive, uniformly-one-directional gap. Fixing *that*
   isn't a matter of plugging in better physiological constants; it would
   need a separate, explicitly-fit "pacing margin" term (e.g. a habitual
   theta ceiling below 1.0, calibrated per athlete from their own history)
   before this backtest could center near zero error and become sensitive
   to a modest cost term like surface at all.

   **Verdict, stated at the grain the evidence actually supports:**
   Stage 5's in-sample surface finding (robust, grade-controlled, low-VIF
   across all 12 clock/impact combinations) **stands on its own evidence,
   uncontradicted** — this backtest could not confirm it, but could not
   refute it either, on either physiology setting tried. The aerobic-fade
   and impact/muscular-fatigue channels are a genuinely different, weaker
   case: those never produced a coefficient trustworthy enough in-sample
   to even reach this backtest (Stage 4's n=16 diagnostic and Stage 5's
   VIF/collinearity results, independent of anything tested here) — "no
   trustworthy candidate produced," not "produced but the arbiter
   couldn't adjudicate it." `tau`/`f0`/`fInf` in `ceiling.ts` are
   unchanged either way. **The load-bearing finding for any future
   attempt to validate a cost term this way: this arbiter needs a fitted
   pacing-margin term, not just accurate physiological constants, before
   it can center near zero error and become sensitive to a modest term at
   all** — a finding about the *method*'s current limits, not a verdict
   on surface, and a materially harder fix than the one first suspected.

7. **Intensity-conditioned slowdown fit — done (2026-07-23).** The user
   raised a methodological objection to everything above stages 5/6 share:
   both assume every segment is run at a roughly constant (if unknown)
   effort — Stage 5 only via the within-run fixed effect, Stage 6's whole
   backtest via `findSustainableTheta`'s sustained-effort ceiling — so any
   pace difference at matched grade gets attributed entirely to surface/
   clock/impact. Real segments aren't all run at the same effort: a
   recovery jog, an aid-station approach, or a fatigue-driven pace drop all
   change how hard the athlete is trying *within* the same run, not just
   across runs. The user's ask: predict pace from an EXPLICIT, measured
   intensity (power or heart rate) plus slowdown factors, and build three
   parallel versions — pulse only, Minetti-modelled power, and measured
   device power — to compare.

   **Built `intensityConditionedSlowdownFit.ts`**: same within-run-fixed-
   effects/WLS/VIF machinery as Stage 5, but the outcome is raw
   `log(speed)` (not log-GAP) and the design gets an explicit `intensity`
   column alongside grade/grade²/surface/clock/impact — one of
   `avgHeartRateBpm`, `avgMinettiGrossPowerWPerKg`, or
   `avgMeasuredPowerWPerKg` per arm. Needed a new field first:
   `avgHeartRateBpm`/`heartRateCoverage` on `MonotonicSegment` (mirroring
   `avgMeasuredPowerWPerKg`'s existing pattern exactly) — heart rate wasn't
   previously exposed at this granularity.

   **Why three arms, not one — none of the three is a free, non-circular
   effort reading:**
   - *modelledPower* is, per point, a deterministic function of that same
     point's own grade+speed (`netToGross(cost(grade)*speed)`,
     `workAccumulation.ts`). Conditioning on it plus grade should leave
     almost nothing for surface/clock/impact to explain.
   - *measuredPower* looked like the non-circular option, but Stage 3's own
     `testStrydSurfaceSensitivity.ts` already found device power is nearly
     blind to surface at matched speed+grade (1.01-1.03x across
     categories) — conditioning on it risks absorbing the very slowdown
     this fit is trying to measure, same mechanism as modelledPower, just
     less completely.
   - *pulse* doesn't move in lockstep with pace — internal effort doesn't
     drop just because rough terrain slows the athlete down — so a real
     surface-driven pace loss should stay visible at matched pulse+grade.
     Same mechanism Stage 3's original within-run HR check found (HR
     survived the same test device power failed), now generalized into a
     joint regression with clock/impact alongside it.

   **A locked-in synthetic test demonstrates the point-level circularity
   exactly**: a segment built with `avgMinettiGrossPowerWPerKg` computed
   consistently from its own (single-point-equivalent) grade+speed, fit
   against a true injected surface effect, collapses to within-run
   R²=1.000 with the intensity column's own VIF blown out (>190) —
   unidentifiable, not "correctly near zero" (which of {intensity, surface}
   the solver credits turned out to be a numerical tie-break artifact of a
   noiseless synthetic setup, not something to trust; the honest, robust
   claim is the VIF blowup, not which column wins). The same construction
   fit with pulse instead recovers the true injected surface offset
   cleanly. See `intensityConditionedSlowdownFit.test.ts`.

   **Real-data run (203 cached activities, 8824 monotonic segments, this
   athlete's own body mass) surfaced something the synthetic test didn't
   predict: real modelledPower is NOT anywhere near the point-level
   circularity signature.** Restricted to the 6400 running/known-surface
   segments (which, in this athlete's data, ALL carry both HR and device
   power — NOT because the two happen to coincide, but because
   `.surface-cache/` was itself pre-filtered back in Stage 0 to
   `hasPower && hasTime` activities only (§14 stage 0's own note). The
   fair-comparison design wanted a broader HR-only population to check
   pulse against; this cache structurally can't provide one — that
   distinction is untestable with the current cache, not moot):

   | intensity basis | within-run R² | gravel | dirt | compacted | path |
   |---|---|---|---|---|---|
   | pulse | 0.127 | −1.94% | −2.80% | −3.03% | −10.17% |
   | modelledPower | 0.441 | −1.02% | −1.72% | −2.02% | −7.91% |
   | measuredPower | 0.137 | −1.01% | −1.86% | −2.27% | −7.65% |

   modelledPower's R²=0.44 is well above pulse's 0.127 — but read that gap
   as "power is still mechanically coupled to pace at the per-point level,
   diluted rather than eliminated by segment-level averaging," NOT as
   "modelled power explains pace better than heart rate." A higher R² here
   is exactly the residual-tautology risk this module's own doc warns
   against reading as fit quality; it says nothing about which arm's
   surface coefficients to trust (that's the coefficient-stability
   comparison below, not this column). R²=0.44 is nowhere near the ~1.0 the
   point-level math predicts, and its intensity column's VIF
   sits at 1.15 (not blown out at all) — the opposite of the synthetic
   fingerprint. **Reason, traced to `monotonicSegments.ts`'s own documented
   design**: `avgMinettiGrossPowerWPerKg` is the average of *per-underlying-
   point* Minetti power across a monotonic run, not
   `netToGross(cost(avgGradient)*avgSpeedMs)` computed from the run's own
   averaged grade/speed — "not computed from the segment's own averaged
   gradient/speed, since the cost curve is nonlinear," per that module's
   own comment. A monotonic segment spans many points with real within-
   segment grade variation (it only requires constant grade *sign*, not a
   constant grade value), so nonlinearly-averaged point power and
   linearly-averaged grade/speed are two different views of the same
   underlying data — the exact point-level tautology partially washes out
   under this aggregation. The synthetic test's single-point-equivalent
   construction is accurate for the underlying formula but not
   representative of what a real multi-point monotonic segment produces —
   worth a follow-up synthetic test with genuine within-segment grade
   heterogeneity if this distinction needs to be pinned down further.

   **What still replicates cleanly despite that surprise: both power-based
   arms under-read the surface slowdown relative to pulse, on every
   category, by a similar margin (roughly half pulse's magnitude on
   gravel/dirt/compacted, about 22-25% smaller on path)** — directionally
   exactly the "power absorbs some of the true slowdown instead of letting
   it land on the surface term" story, just partial rather than complete.
   modelledPower and measuredPower track each other closely (path −7.91%
   vs −7.65%), while pulse alone shows the largest, and per Stage 3's own
   instrument-independence argument, most trustworthy magnitude (path
   −10.17%). `aerobicClock`/`impact` VIFs sit at ~9.1-9.2 in all three arms
   — the same clock-vs-impact near-collinearity Stage 5 already found,
   unaffected by which intensity basis is used.

   **Caveat on the pulse arm specifically, not yet closed: `avgHeartRateBpm`
   is a plain, un-lag-corrected per-point mean.** `hrCalibration.ts`'s own
   documented ~20-45s HR response lag means a segment's contemporaneous
   average HR is partly contaminated by the preceding segment's effort —
   and this isn't a generic noise concern, since path segments are
   systematically the steep ones (Stage 3: path ~10% grade vs paved ~3%),
   so lag-driven HR error is correlated with exactly the category carrying
   this fit's largest coefficient (path −10.17%). Not corrected for here.
   What partly mitigates it without fixing it: **Stage 5's log-GAP fit is
   entirely HR-free and independently produced ~10% for path** — two
   different specifications, one of which structurally cannot have an
   HR-lag problem, landing close together is real evidence the lag isn't
   grossly distorting this number, not proof it's exactly right. Segments
   here average roughly 1-4 minutes (8824 segments / 203 runs, distributed
   over each run's full duration), so a 20-45s boundary lag is a minority
   of most segments' own span — plausible this is a second-order effect,
   not verified. A lagged/trailing-window HR rebuild (matching
   hrCalibration.ts's own smoothing) is the one concrete follow-up worth
   doing before leaning on this fit's pulse coefficients for anything
   downstream.

   **Verdict:** pulse's surface coefficients are the ones to trust over the
   two power-based arms — same conclusion Stage 3 reached, now confirmed
   inside a joint regression that also controls for clock/impact — and
   they're close to Stage 5's own, independently-derived log-GAP-based
   ones (path −10.17% here vs Stage 5's ~10%), which is corroborating
   evidence for both the surface effect's existence and (per the caveat
   above) that HR-lag isn't badly distorting it. Still in-sample, same
   caveat as every other mechanism in this file — Stage 6's held-out
   backtest is the eventual arbiter, once it has a fitted pacing-margin
   term to be sensitive to a modest effect at all (stage 6's own standing
   conclusion). `scripts/fitIntensityConditionedSlowdownModel.ts` runs all
   three arms side by side (plus a pulse-only row that, per the cache note
   above, is currently identical to the intersection row, not a broader
   check).

   **Follow-up: how much of the within-run pace variance does surface
   explain, and what's the natural pace spread inside each category?**
   (`scripts/surfaceExplainedVariance.ts`.) Isolated surface's own
   contribution by re-fitting the pulse-arm model with every segment's
   `surfaceCategory` forced to a single constant (so no surface dummy
   survives) and comparing R²: full model 0.1270 vs. surface-forced-out
   0.1128 — **surface adds ~0.014 of within-run R², about 11% of the full
   model's total explained variance.** Modest in absolute terms, expected
   given grade dominates raw pace variation far more than surface category
   does — not evidence the effect is small or unreliable, just a reminder
   that "R² share" and "coefficient is real and stable" are different
   claims (the latter is what stages 5 and 7's coefficient table
   established).

   Raw (NOT grade-adjusted — descriptive context only) pace per category,
   6400 segments: paved 5.92 min/km (n=1896, std 0.90), gravel 6.18
   (n=2695, std 0.82), dirt 6.14 (n=874, std 0.80), compacted 6.17 (n=643,
   std 0.91), path 6.73 (n=292, std 0.71). Two things worth noting: (1)
   path's raw gap vs. paved (+13.7%) is bigger than its grade-controlled
   fitted coefficient (−10.17%) — expected, since path segments run
   steeper on average (Stage 3: ~10% vs paved's ~3%), so part of the raw
   gap is grade, not surface, exactly the confound Stage 5's grade control
   exists to remove; (2) the fitted surface effects are modest against the
   natural within-category spread (std ~0.7-0.9 min/km, i.e. one path
   segment to the next varies far more than the ~0.6 min/km the fitted
   −10% coefficient implies) — real and consistent on average across
   thousands of segments, but not something that would visibly stand out
   run to run against ordinary pacing variability.

   **Follow-up: wired the pulse-conditioned fit into Stage 6's actual
   held-out finish-time backtest, to directly answer "does this beat the
   old model."** Added `--surfaceFitBasis=logGap|pulse` to
   `backtestSurfaceMultiplier.ts` (same k-fold harness, same coefficient-
   to-multiplier conversion — this only changes which upstream fit
   generates the per-category numbers). Full run, calibrated physiology
   (the athlete's VO2max and body mass), default 20-fold k-fold across the whole
   203-activity pool:

   | candidate | mean signed err% |
   |---|---|
   | baseline (no surface term) | −27.91% |
   | baseline + fitted per-category surface (**pulse**) | −26.82% |
   | baseline + surface-blind uniform control (pulse run) | −26.83% |
   | baseline + fitted per-category surface (**logGap**) | −26.84% |
   | baseline + surface-blind uniform control (logGap run) | −26.86% |

   **Both fits tie with their own blind control again** (differences of
   0.01-0.04 points, noise) — the SAME inconclusive result Stage 6 already
   found for logGap, now shown to generalize to pulse too. This confirms
   the arbiter's insensitivity isn't an artifact of Stage 5's estimation
   method specifically — it's the ~28% uniform under-prediction bias
   itself swamping any correctly-targeted, modest terrain effect,
   regardless of which fit produced it. Reinforces, not contradicts,
   Stage 6's own standing conclusion: a fitted pacing-margin term is the
   prerequisite for this backtest to validate ANY surface-fitting method,
   old or new — not yet built.

   **Follow-up: does pulse actually track power at segment granularity?**
   (`segmentPulsePowerFit.ts`, `scripts/fitSegmentPulseToPower.ts`.)
   Stage 7's three intensity arms fit pulse and power as separate,
   parallel predictors of pace — never against each other. Direct within-
   run-demeaned bivariate check on the same 203-activity/6400-segment
   library: **modelled power barely tracks pulse at all (R²=0.0072)**;
   measured/device power tracks it somewhat better but still loosely
   (R²=0.1886). Both are well below `hrCalibration.ts`'s own existing
   pooled, cross-race, trailing-smoothed number (0.31 raw → ~0.43
   smoothed) — expected, not a contradiction: that fit pools RAW/UNDEMEANED
   pairs ACROSS whole races (so a harder day's simultaneously-higher power
   AND higher HR contribute a cross-run correlation this fit deliberately
   removes) and trailing-smooths power over ~75s first, where this fits
   WITHIN-RUN, at monotonic-segment (not per-point) granularity, with no
   smoothing.

   **Read the CONTRAST, not the absolute numbers, as the defensible
   finding: measured power (R²=0.1886) carries roughly 26x the within-run
   HR signal that modelled power does (R²=0.0072), on the exact same
   segments, same demeaning, same lack of smoothing, same lag.** Since
   both arms share every one of those handicaps equally, the gap between
   them can't be explained away by methodology — device power carries
   real within-run effort information that pace-derived power essentially
   doesn't. (One caveat even here: Stryd's own internal smoothing may
   align it better with HR's own lagged response than a truly raw signal
   would, which could flatter this number somewhat — "carries more
   within-run effort signal," not "proven to carry genuine effort
   signal.")

   The absolute near-zero for modelled power is a LOWER BOUND, not a
   clean measurement of true decoupling — no smoothing plus HR's own
   ~20-45s lag (hrCalibration.ts's own real-data finding: R² rose from
   0.31 to ~0.43 from smoothing alone) means some of this could be
   attenuation, not zero underlying relationship. Consistent with, but
   does not prove, Stage 7's premise. And that premise is worth stating
   precisely: Stage 7 distrusted modelled power because it's a
   DETERMINISTIC function of pace (a math property, independent of HR) —
   this result is a related but distinct observation, not a retroactive
   proof of that circularity concern. What it DOES cleanly support is
   forward-looking: HR carries information pace-derived power doesn't,
   which is the actual case for using pulse as an intensity term, not
   confirmation that modelled power was circular all along.

   **Follow-up: is the near-zero modelled-power number an artifact of HR
   lag, or real decoupling?** The previous paragraph flagged the absolute
   near-zero as a lower bound contaminated by lack of smoothing/lag
   correction. Cheapest way to check before building any smoothing
   machinery: restrict the same fit to long segments only (`timeS ≥
   180s`), where HR lag (~20-45s) contaminates a much smaller fraction of
   the segment's own average. If the near-zero was mostly a lag artifact,
   long segments should recover materially more R². If it doesn't move,
   the decoupling is real.

   Result, same 203-activity library, 1134/8824 segments (854/6400
   running segments, 159/203 runs) survive the 180s floor — a real
   survivor count, not noise:

   | basis | full library R² | long-segments-only R² |
   |---|---|---|
   | modelled power | 0.0072 | 0.0010 |
   | measured power | 0.1886 | 0.3632 |

   **The two arms diverge sharply.** Modelled power doesn't move — if
   anything it's slightly lower, both numbers indistinguishable from
   noise. Restricting to segments long enough that lag can only
   contaminate a small fraction of the average recovers nothing, which is
   the signature of genuine decoupling, not an artifact fixable by
   smoothing or lag-correction: grade-adjusted pace essentially doesn't
   predict this athlete's within-run HR variation, at any segment length
   tested. This is a meaningful, load-bearing result for the project's
   architecture — it's the empirical case for treating pulse as carrying
   information pace-derived power doesn't, which is what justifies
   Stage 7 treating them as separate intensity arms rather than
   redundant ones.

   Measured power moves a lot — R² very nearly doubles. That's the
   signature of real, lag/short-segment-attenuated signal: the
   relationship exists and is partially masked at full-library
   granularity by segments too short for HR to have caught up. If there's
   a reason to want a tighter power-pulse relationship later (e.g. as a
   cross-check on a device's own power reading, or a calibration input),
   this is where an explicit lag/smoothing correction — adapting
   `hrCalibration.ts`'s own `trailingMeanPower()` pattern to per-point
   data before segment aggregation — would likely pay off further, since a
   naive duration floor alone already recovered this much. It would not
   pay off for modelled power, where the 180s cut already shows there's
   essentially nothing to recover.

   **Follow-up: perfect/flat-pacing finish-time model, held-out
   backtest.** (`findFlatPacedFinishTime()` in `solver.ts`,
   `scripts/backtestFlatPacing.ts`.) Literature on sustainable effort by
   race duration (psychobiological/central-governor pacing models,
   Peronnet-Thibault aerobic decay timescales, measured ultra intensity as
   a fraction of VO2max, Jeukendrup carb-oxidation ceilings matching this
   app's own fueling defaults) supports the existing tau/f0/fInf decay
   shape as a defensible functional form, though its specific numeric
   defaults remain calibration values, not literature-derived ones. Given
   that, added an alternative to the existing theta-based
   (`findSustainableTheta`) time solver: `findFlatPacedFinishTime` assumes
   the race is run at a single flat effort level matching the athlete's
   own fitted tau/f0/fInf ceiling curve for the race's own duration — a
   fixed-point solve (candidate total time T → simulate at flat effort for
   T → does the resulting actual duration equal T?), coarse-scanned then
   bisected, seeded off `findSustainableTheta`'s own estimate. Explicitly
   NOT a replacement for the existing model — Plan B's standing
   constraint — evaluated as a candidate addition only if the backtest
   supports it.

   Backtested against `findSustainableTheta` with `backtestSurfaceMultiplier.ts`'s
   same k-fold discipline: per fold, fit `ceilingParams` via
   `fitTauFInfWithSupportGate` on the training pool (target held out), run
   both models against the SAME fitted params, compare each to the
   target's own actual finish time. Two runs, calibrated physiology
   (the athlete's VO2max and body mass):

   - **Default (evenly-spaced-by-index) target selection, 17/17 folds
     completed** — all folds happened to land under 2.4h (this sampling
     draws heavily from the numerically-dominant short training runs).
     Overall mean signed error: theta −27.43%, flat −24.77%. Flat-paced
     improved on theta in every one of the 17 folds, by 0.00-4.10
     percentage points — small but completely one-directional.
   - **`--targetSelection=longest` (sorts by actual finish time
     descending, takes the top 20), 20/20 folds attempted, 17 feasible for
     both models** — durations spanned 2.18h-24.55h in the candidate
     pool. Overall: theta −26.19%, flat −24.52% (n=17). By bucket: 2-4h
     (n=16) theta −25.63% vs flat −23.94%; 4-8h (n=1, not meaningful
     alone, a 4.30h training run) theta −35.10% vs flat −33.82%. By
     whether the old model was aerobically- vs fuel-limited:
     aerobically-limited (n=16) theta −29.80% vs flat −28.08%; the single
     fuel-limited fold moved the OPPOSITE direction (theta +31.64% vs
     flat +32.36%, flat slightly worse) — exactly the failure mode
     flagged as a real possibility before this was built, though n=1 is
     nowhere near enough to act on.

   **The 3 infeasible folds are exactly the 3 longest races in the whole
   library — Soria Moria (24.55h), Ås Backyard Ultra (13.39h), Ecotrail
   80 (8.41h) — and in every one of the three it's specifically
   `findFlatPacedFinishTime` that bonks while `findSustainableTheta` stays
   feasible.** Not "both models fail on long races" as first assumed —
   this is a structural asymmetry. `findFlatPacedFinishTime` commits to
   exactly 100% of the fitted long-run ceiling for the whole race with no
   safety margin; `findSustainableTheta` explicitly bisects for the
   LARGEST θ<1 that avoids bonking, so it always has a margin degree of
   freedom flat-pacing doesn't. Compounding this: the backtest fuels
   every fold at a single flat 60g/h (`formInputs.intakeGPerH`), not the
   athlete's own actual per-race intake — this athlete's real numbers for
   two of these three races were 80g/h (Ecotrail 80) and 120g/h (Soria
   Moria), both well above the model's assumption. A model with no margin
   knob, fed noticeably less carbohydrate than what was actually
   consumed, bonking on exactly the longest 3 races is the expected
   outcome of that combination, not evidence flat-pacing is wrong at long
   durations — the test as built can't currently distinguish "flat-pacing
   is a bad idea for ultras" from "flat-pacing has no margin and was
   underfed in this test."

   **The prediction-direction check the theory needs is also not the one
   this backtest currently answers.** 16 of the 17 feasible folds predict
   FASTER finishes than what actually happened (signed error −14% to
   −35%) — a large, systematic under-prediction bias that dwarfs the
   1-2 percentage point flat-vs-theta gap sitting on top of it. Only the
   one fuel-limited fold predicts slower. Until that ~27% baseline bias
   (consistent with Stage 6's own baseline-model number) is addressed,
   any duration-shaped signal from flat-pacing is a small perturbation on
   a much bigger, unrelated miscalibration.

   **Surprising, not-yet-trusted tau/fInf finding.** The per-fold joint
   fit (`fitTauFInfWithSupportGate`, tier="joint", 17 of 20 folds) is
   remarkably stable at **tau≈22-24 minutes, fInf≈0.772-0.777** —
   nowhere near the tau=250min/fInf=0.38 calibration defaults used
   everywhere else in this plan (including the "2-4×tau" prediction
   above, which assumed tau≈4.2h). The other 3 folds — coincidentally the
   3 shortest targets in the sample (2.2-2.5h) — fail the joint fit's own
   support gate and fall back to tier="tauOnly": tau=2622min (43.7h!),
   fInf held at the unfit default 0.38. A "trusted" fit swinging between
   22 minutes and 43.7 hours depending on which single race (out of 203)
   gets excluded is itself a red flag, not a settled number — plausible
   explanations include tau and fInf being poorly identified against each
   other in this dataset (a small-tau/high-fInf curve and a
   large-tau/low-fInf curve can fit similarly without genuinely
   long-duration data to disambiguate them), or the support gate's own
   thresholds being too permissive. **Do not use tau=22min/fInf=0.777 as
   a recalibration of the app's defaults on the strength of this alone** —
   it needs its own dedicated investigation (stability across bootstrap
   resamples, sensitivity to which races are informative) before it's
   trusted either way.

   **Read honestly: this backtest currently has three confounded problems
   stacked on top of each other** — a large baseline under-prediction
   bias unrelated to pacing strategy, a flat-pacing model with no margin
   being tested under a fueling assumption well below what this athlete
   actually uses on long days, and a joint tau/fInf fit whose long-run
   parameters are unexpectedly unstable across folds. Any one of these
   would be enough to keep this from being a clean test of "does
   flat-pacing help more at long durations." Worth fixing before drawing
   further conclusions: (1) feed each held-out fold its own actual
   fueling rate instead of one flat default, (2) decide whether
   `findFlatPacedFinishTime` should gain its own margin parameter (mirror
   theta's) rather than assuming 100% of the ceiling is holdable, (3)
   separately investigate why the joint tau/fInf fit is this sensitive to
   which race is excluded.

   **Follow-up: fixed the tau/fInf fit being swamped by short training
   runs, then investigated why the fixed fit's fInf still looks high.**
   (`pacingFit.ts`'s `poolIndicesInformativeAtReference`,
   `scripts/diagnoseTauFInfFit.ts`, `scripts/compareHrVsModelledPower.ts`,
   `scripts/predictHrAtFInf.ts`.)

   **The bug.** `fitTauAcrossRaces`/`fitFInfAndTauAcrossRaces` pool every
   supplied race's squared within-race slope into one unweighted sum, and
   the existing `unresponsive`/`informativeRaceCount` report is evaluated
   at the FINAL fitted tau — circular, since a small enough candidate tau
   makes almost any race look "responsive" (its ceiling saturates within
   a couple tau's regardless of the race's own duration). On this
   athlete's real 203-activity library (100 races under 1h, 82 between
   1-2h, only 2-3 genuine multi-hour races), that let the short training
   runs outvote the real ultras purely by count: the joint fit collapsed
   to tau=22min/fInf=0.777, reporting 158-199 of ~202 races as
   "informative" — nowhere near true, and nowhere near the tau=250min/
   fInf=0.38 calibration defaults.

   **First attempt, rejected.** Anchoring the search range's lower bound
   to the longest race instead of the shortest (mirroring how the upper
   bound already works) fixed the real-data case cleanly, but broke an
   existing synthetic recovery test (races spanning 1-18h with a true
   tau~300 pooled together — 0.3× the 18h race's own duration excluded
   the true value from the search range entirely) and would fail on any
   fold that kept a genuinely long race in the training pool. A wide
   search range can never exclude the true value; narrowing it was the
   wrong lever.

   **The fix.** Restrict which races vote in the pooled objective, using
   a non-circular test evaluated at the INCOMING reference tau (whatever
   is already configured/defaulted, not the tau this search is trying to
   produce): a race only counts if its own trimmed duration is at least
   as long as that reference, since a race needs to span roughly one
   time constant to show the decay's actual shape, not just a slice of a
   smooth curve's local slope. The search range itself is untouched.
   Verified on real data against both a Soria-Moria-excluded and a
   Soria-Moria-included fold: tau lands at 317-412min and stays stable
   (within a few minutes) across every duration floor tested from 0h to
   4h, correctly identifying only the 2-3 genuinely long races
   (Ecotrail 80, Ås Backyard Ultra, and Soria Moria when present) as
   informative. Two new regression tests lock this in (many short races
   pooled with a couple of long ones, for both `fitTauAcrossRaces` and
   `fitFInfAndTauAcrossRaces`); all 58 pre-existing tests in this file
   pass unchanged.

   **Why is the fixed fit's fInf (~0.70-0.74) still so much higher than
   the 0.38 default?** Investigated three candidates:
   1. *VO2max too low, fInf absorbing the error* — ruled out, and not
      just empirically: refit at four VO2max values 12 ml/kg/min apart
      gave the exact same fInf every time. This fitting method minimizes the SLOPE of
      (power/ceiling) over time, and VO2max only ever rescales that
      whole series by one constant, identically for every candidate
      (fInf, tau) — a uniform rescaling can't change which candidate
      minimizes a slope. The fit is mathematically invariant to VO2max;
      it can never detect or correct a VO2max error in either direction.
   2. *Ås Backyard Ultra's lap-format pacing (paced to a lap time budget,
      not to fatigue) inflating fInf* — tested by excluding it and
      refitting on Ecotrail+Soria Moria alone: fInf moved from 0.696 to
      0.678, barely. Not the primary driver.
   3. *Modelled power is pace-derived and misses real fatigue that heart
      rate would show* (this session's own earlier finding: pulse vs.
      modelled power R²=0.007) — checked directly by binning Ecotrail 80
      and Soria Moria into 30-minute windows and comparing heart rate's
      own trend to modelled power's. If power were hiding real fatigue,
      HR should rise while power stayed flat (cardiac drift at constant
      output). Instead **HR and modelled power decline together in both
      races** — Ecotrail's HR is flat (+0.03 bpm/hour) alongside a mild
      power decline; Soria Moria's HR drops ~20bpm (132→112) over 26.5h
      right alongside a declining power trend. This is the signature of
      normal self-regulated pacing (slow down, heart rate drops with the
      reduced output), not hidden fatigue the power model can't see.

   **A concrete plausibility check.** Converted fInf into a predicted
   heart rate using the existing `hrCalibration.ts` machinery
   (`fitHrToEffortCalibrationAcrossRaces` + `predictHeartRateFromEffortFraction`,
   pooled across all 203 activities with HR data):

   | fInf | predicted HR | calibration R² |
   |---|---|---|
   | 0.38 (old default) | 71 bpm | 0.044 |
   | 0.65 | 134 bpm | 0.100 |
   | 0.70 | 142 bpm | 0.105 |
   | 0.737 (fitted) | 147 bpm | 0.108 |
   | 0.85 (LT2 cap) | 162 bpm | 0.115 |

   147 bpm sits right inside this athlete's own observed sustained-race
   HR (138-151 bpm through most of Ecotrail, ~130-137 bpm through the
   early-mid hours of Soria Moria) — a real, physiologically ordinary
   number. The OLD default (0.38) predicts 71 bpm, essentially resting
   heart rate — implausible for a multi-hour race, and a number this
   athlete's data flatly contradicts. Read this as "not obviously wrong,"
   not as independent proof: the calibration's own R² is low (0.04-0.11,
   markedly lower than the ~0.31-0.43 this same mechanism is documented
   elsewhere in this file as achieving — likely a different
   VO2max/fInf/tau configuration or race subset, not re-derived here),
   and the check is partly self-referential (the candidate fInf feeds
   into computing the effort-fraction that gets regressed against HR).

   **Verdict:** the fixed fit's high fInf is not an artifact of the
   swamping bug, VO2max miscalibration, the backyard-ultra format, or
   modelled power hiding real HR-visible fatigue — every one of those
   was checked and ruled out or found not to be the primary driver. It
   looks like a genuine, athlete-specific signal: this athlete's own
   heart rate and pace-derived power both decline only modestly over
   8-26 hour efforts. Still resting on thin support (only 2-3 races ever
   qualify as informative, durationDiversityRatio~3, barely above the
   2x trust minimum) — worth more long-duration race data before treating
   ~0.7 as a new calibration default, but no longer a number to dismiss
   as a bug. One residual limitation in the fix itself: it gates voting
   on duration ≥ the reference tau (250min by default), so it can confirm
   tau is at least roughly reference-sized but is structurally blind to a
   genuinely SMALLER true tau — self-consistent here (317-412min,
   comfortably above 250) but not an unbiased estimator in general.

   **Follow-up: improving the shipped "Estimated HR" feature.**
   (`hrCalibration.ts`'s `fitHrToEffortCalibrationAcrossRaces`,
   `scripts/diagnoseHrCalibration.ts`, `scripts/evaluateHrPrediction.ts`.)
   Since the app already surfaces a per-split estimated heart rate (added
   earlier — commit `1f35970`), and heart rate is a number athletes relate
   to directly, this checked whether that estimate could be made more
   accurate. Re-running the calibration's own documented real-data check
   (R²=0.31 raw → ~0.43 smoothed) against this athlete's full 203-activity
   library gave only R²≈0.11 — a big gap, because that documented number
   came from 3 curated real ultras, not a library that's 90% ordinary
   training runs. Sweeping a minimum-duration floor on the pool recovered
   R² up to ~0.37 at a 4-8h floor (n=3 races) — the same short-run-
   swamping shape as the tau/fInf bug above.

   **R² isn't the metric that matters here, though — predicted bpm error
   is.** Measured directly: for Ecotrail 80 and Soria Moria (leave-one-out,
   excluding each from its own calibration), predicted heart rate per
   30-minute bin vs. actual mean HR, before any fix:

   | race | MAE | bias |
   |---|---|---|
   | Ecotrail 80 (8.4h) | 7.82 bpm | −4.17 bpm |
   | Soria Moria (24.6h) | 12.60 bpm | −10.59 bpm |

   Both races show a real, systematic under-prediction, growing with race
   length. Mechanism: the pool is dominated by short, easy training runs
   sitting at low effort fractions, so the fitted line is only really
   anchored at the low end — predicting heart rate for a long race's much
   higher effort fractions means extrapolating well past where the line
   was actually constrained, in a consistent direction (under-predicting).

   **Fix:** reused `pacingFit.ts`'s `poolIndicesInformativeAtReference`
   (exported for this purpose) to restrict `fitHrToEffortCalibrationAcrossRaces`
   to races at least as long as the incoming reference tau, same
   fallback-to-everyone safety net as the tau/fInf fix. Verified on the
   metric that matters, not just R²: re-running the same held-out MAE
   check with the fix in place —

   | race | MAE (fixed) | bias (fixed) |
   |---|---|---|
   | Ecotrail 80 | 6.09 bpm (−22%) | −0.78 bpm |
   | Soria Moria | 9.82 bpm (−22%) | −3.52 bpm |

   A real, meaningful improvement on genuinely held-out long races, not
   just a tighter in-sample R² — confirmed before touching production
   code, per the standing lesson that pooled-R² can look better after
   filtering without the actual output changing (predicted HR barely
   moved, 147-150bpm, across every floor tested in the R²-only sweep,
   which is what raised the "is this cosmetic" question in the first
   place). One regression test locks in the fix (many short races with a
   deliberately different HR-effort relationship pooled alongside two
   long races with the true one — the fit recovers the long races'
   relationship); all 11 pre-existing tests in this file pass unchanged.

   Same caveat as fInf: only 2 races ever qualify as long enough in this
   library, so this calibration is fragile and will keep shifting as more
   long races accumulate — and predicting a future run's absolute bpm has
   a hard ceiling this can't remove regardless of data volume, since
   day-to-day baseline scatter (heat, sleep, hydration) shifts heart rate
   at a given effort independently of anything this fit can see.

   **Follow-up: the "long races only" explanation above was wrong — a
   lag/warm-up check found the real mechanism, and a complementary fix.**
   (`scripts/diagnoseHrLag.ts`, `scripts/evaluateHrStartTrim.ts`.) Asked
   directly: why require long races at all, instead of finding a better
   lag or smoothing the signals so short races correlate too? Tested
   both parts of that question on real data, since the original
   "short races sit at low effort fractions" explanation turned out to
   be checkable and wrong:
   - Sweeping smoothing window × explicit lag offset per race found
     short races often correlate WITHIN themselves just as well as, or
     better than, the long ones (several short races hit r=0.65-0.83 at
     their own best window/lag; Ecotrail only reached r=0.25, Ås
     Backyard a bare r=0.02).
   - Comparing the effort-fraction range each duration bucket actually
     covers found short races reach effort fractions AS HIGH OR HIGHER
     than long races (<1h bucket's 90th percentile was 0.99; the ≥4h
     bucket's was only 0.75) — the opposite of the original "low effort
     fraction" story.

   **The real mechanism:** `fitHrToEffortCalibrationAcrossRaces` had no
   start-of-race trim at all — every race's first few minutes (heart
   rate still settling from resting toward a new steady workload, a
   genuine physiological transient, not the same ~60-90s VO2-kinetics lag
   the existing power smoothing already handles) were included
   unfiltered. That's a negligible fraction of a many-hour race's usable
   window but can dominate a short one, biasing the pooled intercept
   toward "lower HR for a given effort" — matching the observed
   under-prediction bias directly.

   Tested head-to-head against the duration gate, on the same held-out
   MAE metric (Ecotrail 80, Soria Moria, leave-one-out): trimming the
   first 10-20 minutes of every race, using the FULL 202-race pool (no
   duration gate at all), cut MAE from 8.67→7.64bpm (Ecotrail) and
   12.95→10.14bpm (Soria Moria) — meaningful, using far more data than
   the 2-race duration-gated fit. But it still didn't beat the duration
   gate alone (6.87/10.34bpm on this script's own reimplementation).
   **Combining both — the start trim on top of the duration gate — beat
   either alone**: 6.66-6.73bpm (Ecotrail) and 9.87-9.93bpm (Soria Moria)
   at a 15-20 minute trim. Implemented as `START_TRIM_MINUTES=15` in
   `hrCalibration.ts`, applied alongside the existing duration gate, not
   instead of it — the two fixes address different problems (a
   transient at the start of every race vs. too little effort-fraction
   coverage across the whole race in short easy efforts) and are
   complementary, not redundant. One new regression test (mirrors the
   existing late-drift-cutoff test, but at the start); all 412 tests in
   the project pass.

   Worth remembering: this doesn't fully resolve the "why do we even need
   long races" question — the duration gate is still doing real,
   separate work (confirmed by the combined result beating start-trim
   alone) — but it's no longer explained by short races being noisier or
   narrower-range, and the corrected mechanism (start-of-race transient)
   is a genuinely different, useful finding the original explanation
   missed.

   **Follow-up: explicit lag, nonlinearity, and a residual plot.**
   (`scripts/evaluateHrLagAndNonlinear.ts`, `scripts/dumpHrResiduals.ts`.)
   Two more direct questions, both tested on held-out MAE rather than
   assumed:

   - **Does an explicit lag on top of the existing 75s trailing-mean
     smoothing help?** No — monotonically worse in both races as the lag
     grows (Ecotrail: 6.73→13.57bpm from 0s to 120s; Soria Moria:
     9.93→12.05bpm). The trailing mean already biases toward the recent
     past, which is doing the delay-correction job; an *additional*
     explicit shift double-counts it.
   - **Is the true HR-effort relationship nonlinear?** Fit a quadratic
     term (weighted least squares, inverted via the quadratic formula)
     against the same long-only + start-trimmed pool. Mixed and telling:
     it *helped* Soria Moria (9.93→9.05bpm) but *hurt* Ecotrail
     (6.73→9.20bpm), while R² barely moved either time (0.334→0.337,
     0.430→0.443). That's the signature of a free parameter fitting
     whichever single other race happens to be in that leave-one-out
     training set, not genuine curvature — with only 1-2 races informing
     each model, there's no way to distinguish real nonlinearity from
     race-specific idiosyncrasy. Left as linear; adding this parameter
     would be adding risk, not signal, on the current data.

   **Residual-vs-actual-HR plot** (rendered as an artifact, held-out
   error per 30-min bin vs. the bin's own actual mean HR): both races
   show a clear negative slope — error trends from positive
   (over-prediction) at lower actual HR toward negative
   (under-prediction) at higher actual HR (Ecotrail: slope −0.94
   bpm-error/bpm-actual; Soria Moria: −0.46). This is the textbook
   signature of **regression to the mean** in a linear fit: predictions
   for actual values far from the training pool's own mean HR get pulled
   back toward it in both directions — not evidence of a missed
   nonlinearity (consistent with the quadratic test just above), and
   expected to be worse than it would be with more long races anchoring
   the fit.

   **Follow-up: a lab-derived HR calibration, from LT1/LT2 and fat-ox
   thresholds instead of pooled training-run data.** (`hrCalibration.ts`'s
   `fitHrToEffortCalibrationFromThresholds`, wired into `RunLibraryPanel.tsx`.)
   Prompted by the user asking directly why this needs long races at all,
   given the app already captures `lt1HeartRateBpm`/`lt2HeartRateBpm` (until
   now reference-only, never fed into any calculation) alongside
   `lt1Fraction`/`lt2Fraction`. Those fractions are already expressed in the
   exact %VO2max units `sustainableFraction()` operates in, so converting
   them to the same effortFraction the HR calibration regresses against
   needs no Minetti pace conversion, no altitude adjustment, no terrain/GPS
   noise at all — none of the machinery (duration gates, start trims, lag
   sweeps) the rest of this investigation needed: `effortFraction =
   labFraction / sustainableFraction(0, ceilingParams)`. LT2's own
   effortFraction comes out to exactly 1.0 whenever the entered lt2Fraction
   matches `ceilingParams.lt2Fraction` — not a coincidence, a direct
   consequence of LT2 already being defined elsewhere as the ceiling's own
   fresh/undecayed cap.

   Also added an optional `heartRateBpm` field to `FatOxPoint` (previously
   `{paceMinPerKm, fatGPerMin, carbGPerMin}` only) so a fat-ox/metabolic-cart
   test's own recorded heart rate — if the athlete has it — can contribute
   more anchor points beyond just LT1/LT2's two. Fat-ox points need one extra
   conversion step (pace → gross power via the same Minetti curve the rest
   of the app uses, then power → %VO2max via `maxAerobicPower`) since
   they're recorded in pace/oxidation-rate terms, reintroducing some Minetti
   uncertainty LT1/LT2 avoid — still a controlled lab measurement, not
   real-world GPS data.

   With exactly 2 points (LT1+LT2 only), the fitted line passes through both
   exactly by construction — R² reads 1.0, which is a property of having
   only 2 points, not a confident fit; the UI explicitly calls this out
   rather than displaying a misleadingly perfect-looking R².

   **Shown as a genuinely separate, parallel calibration in
   `RunLibraryPanel.tsx`'s Settings UI**, not merged into or replacing the
   existing training-history-pooled one — each with its own "Apply" button,
   so the athlete chooses which (if either) actually drives the app's
   `estimatedHeartRateBpm`. Per the user's request to make the difference
   between the two visible: a "Derived vs. entered heart rate" block shows,
   for each LT1/LT2 anchor with an entered heart rate, what the
   training-history calibration itself predicts at that same effort
   fraction, alongside the entered value and their delta — a direct,
   concrete check of whether training data and lab thresholds agree, using
   both fitting mechanisms as cross-validation against each other rather
   than picking one and hiding the other. Five new tests (for the new
   fitting function, exercising the exact-2-point case, fat-ox inclusion/
   exclusion by presence of heart rate, and the null "too few points"
   cases); all 417 project tests pass. Not yet verified in a real browser —
   no browser-automation tool was available this session, so this is
   type-checked and unit-tested but not visually confirmed end-to-end.

   **Follow-up: the joint fit's own candidate-selection step was quietly
   starving it down to 2 informative races — found and fixed.**
   (`scripts/reproduceLiveTauFInfFit.ts`, `scripts/
   investigateRunSelectionSensitivity.ts`, `scripts/decoupledCapSweep.ts`,
   `scripts/diagnoseBackyardMissing.ts`, `suggestRuns.ts`'s
   `selectDurationPriorityRuns`.) The swamping bug above was fixed at the
   *fitting* layer (`poolIndicesInformativeAtReference` correctly ignores
   short races once they're in the pool) but that still depends on the
   long races making it into the pool in the first place — this asked
   whether `suggestRunsForFit`'s own candidate selection was silently
   doing the opposite of the fix, by never surfacing them as fetch
   candidates at all.

   `reproduceLiveTauFInfFit.ts` (mirrors the app's real auto-fetch + fit
   pipeline exactly, from `backfill()` through `fitTauFInfWithSupportGate`)
   confirmed the joint fit was landing on a plausible-looking result
   (tau=445min, fInf=0.678, no boundary hit) but with only 2 of 30 fetched
   races counted as informative. `investigateRunSelectionSensitivity.ts`
   widened the lens: a full-pool fit (fetching every available run since
   the cutoff, not just the 60-candidate subset) found a 3rd genuinely
   long, informative race — Ås Backyard Ultra, 13.7h, second-longest race
   in the whole library — that the production 60-candidate selection was
   dropping entirely, and leave-one-out on the full pool's informative set
   showed the result shifting depending on which of these rare long races
   was included, exactly the "thin support" fragility flagged (but not yet
   traced to a cause) in the surprising-tau/fInf finding earlier in this
   section.

   `decoupledCapSweep.ts` isolated *which* knob was responsible by holding
   the per-bucket pool at the real production value (60) and varying only
   the final total-candidate cap: Ås Backyard was absent from the
   `durability` bucket's own suggestions at every cap tested, meaning it
   never even reached the pool — it wasn't merely being crowded out by
   the 60-candidate slice downstream. `diagnoseBackyardMissing.ts` then
   instrumented `suggestRunsForFit`'s durability bucket step by step and
   found the exact mechanism: the old logic exempted only the single
   longest run from descent-based competition (`pool[0]`), then sorted
   every other candidate — including Ås Backyard, second-longest overall
   and well above the 1-hour durability floor — purely by descent/km with
   zero credit for duration. Confirmed against the real library: Ås
   Backyard's own descent/km landed at 13.9 m/km, sandwiched between nine
   ordinary training runs at 12.4-15.6 m/km, and `evenlySpacedPicks`'s
   even-index-spacing math (picking 59 of 121 candidates) simply never
   sampled that exact value — never appearing in any bucket regardless of
   how high the per-bucket candidate count was raised.

   **Fix:** `selectDurationPriorityRuns` (new in `suggestRuns.ts`) exempts
   more than just the single longest run from descent competition — it
   walks the duration-sorted pool from the top, keeping a run in the
   duration-priority set only while it's a meaningful step down from the
   last one kept (ratio >= `DURATION_PRIORITY_GAP_RATIO` = 1.3), capped at
   `DURABILITY_DURATION_PRIORITY_COUNT` = 5 slots. This reaches genuinely
   distinct duration tiers (like Ås Backyard sitting well above the bulk
   of shorter runs) without a flat top-N cutoff, which would instead burn
   every priority slot on arbitrary members of one similar-duration
   cluster when several long runs happen to be nearly tied (see the
   preserved "diversifies durability candidates by descent" test). A new
   regression test locks in the motivating case (a duration standout with
   an unremarkable descent/km, sitting strictly between several
   evenly-spaced decoys); all 418 project tests pass.

   **Verified against the real library, both directly and end-to-end.**
   `decoupledCapSweep.ts` re-run with the fix: Ås Backyard now clears the
   `durability` bucket (combined rank 4 of 146, alongside Ecotrail 80 at
   rank 5 and Soria Moria at rank 2), and the informative race count rose
   from 2 to **3 of 30**, stable across every total-cap tested (60/70/80/90
   all give tau=412min, fInf=0.696 — noticeably MORE stable than the old
   2-race support, which is exactly the fragility this was meant to fix).
   `reproduceLiveTauFInfFit.ts` re-run end-to-end through the real
   production pipeline confirms the same: tier=joint, tau=412min,
   fInf=0.696, durationDiversityRatio=28.07, informative=3/30, no search-
   boundary hits. Not a dramatic swing from the pre-fix numbers (tau
   412min vs. 445min, fInf 0.696 vs. 0.678) — reassuring on its own, since
   it means the earlier fInf≈0.7 finding wasn't an artifact of this
   particular selection bug — but the fit now rests on one more
   genuinely-long, genuinely-informative race than before, and the
   candidate-selection layer no longer silently drops known-informative
   long races regardless of how generous the per-bucket count is set.

   **Follow-up (2026-08-18): blended the lab-threshold anchor directly
   into the race-pooled fit, instead of the two only ever competing as an
   either/or fallback.** Prompted by a real user report: predicting a 10k
   (Askerspurten, actual 42min) gave 47min at an estimated 157bpm, well
   below the user's own entered LT2 HR — while a longer
   race (Saksumdal) predicted believably. Root cause: by this point
   `runFitBatch.ts` had evolved (undocumented here at the time) from the
   "two separate calibrations, athlete picks which" UI described above
   into a single auto-applied pipeline where `fitHrToEffortCalibrationFromThresholds`
   only ever ran as a fallback (`hrCalibrationFit ?? fromThresholds(...)`)
   for an athlete with NO usable race-pooled fit at all. For this athlete
   — plenty of confirmed races, several long enough to clear the 250min
   reference bar — the race-pooled fit always won outright, so the
   lab-measured LT2 anchor (exactly the near-threshold/short-race
   information the race pool structurally can't have, per the "long
   races only" restriction above) never touched the calibration actually
   applied.

   Also found and fixed a second, compounding bug on the same code path:
   the threshold-fallback call was reading `formInputs.lt1Fraction`/
   `lt2Fraction` directly — the raw fields, which stay at their 0.65/0.85
   defaults whenever the athlete entered LT1/LT2 as pace instead (as this
   user had: `lt2PaceMinPerKm` set, pace+HR entry mode). Only
   `resolveLt1Lt2Fractions` honors that override. Even if the fallback
   HAD fired, it would have anchored the wrong effortFraction at the
   user's real LT2 heart rate.

   **Fix:** `buildThresholdAnchorPoints` (factored out of
   `fitHrToEffortCalibrationFromThresholds`, now shared) is always
   computed from the RESOLVED lt1Fraction/lt2Fraction and passed into
   `fitHrToEffortCalibrationAcrossRaces` as a new `thresholdAnchors`
   option, blended into the SAME weighted regression as the pooled race
   data — one calibration, not a chooser between two. Anchor points get
   a bounded total weight (`THRESHOLD_ANCHOR_WEIGHT_FRACTION = 0.25`× the
   race pool's own total weight, split evenly across however many anchor
   points exist), added only AFTER the existing `MIN_FIT_POINTS` gate on
   real race data — a handful of lab points can pull an already-qualifying
   fit toward the athlete's own measured threshold, but can never let a
   fit through (or dominate one) that real race history couldn't support
   on its own. This directly targets the reported failure (the near-LT2/
   short-race end of the line was pure extrapolation from lower-effort
   long-race data) without reopening the original swamping bug the
   long-race restriction exists to prevent (a handful of anchor points
   can't outvote dozens of short races the way the short races themselves
   could). `fitHrToEffortCalibrationFromThresholds` itself is unchanged
   and still used standalone as the last-resort fallback for an athlete
   with too little race data to fit at all.

   Two new regression tests: one confirms a threshold anchor measurably
   pulls the fit's prediction at the anchor's own HR toward the anchor
   (without fully overriding what the race data shows at its own, lower
   effort levels); the other re-runs the original "2 long races vs. 100
   misleading short races" regression test with a truth-consistent anchor
   added, confirming the long-race protection still holds (`raceCount`
   stays 2, slope unaffected). All 463 project tests pass.

   Separately (not a calibration bug, but found while tracing the same
   report): `App.tsx`'s `activeResult` — which drives the Results page's
   avg pace/GAP/HR row and elevation-pace chart — fell straight from the
   user's target time to the zero-margin theoretical ceiling, with no
   path through the fitted pacing-margin curve at all. Whenever "Chosen
   pacing" was the promoted headline stat, everything below it was still
   silently describing the ceiling plan instead. Fixed to follow the same
   priority ResultsSummary uses for its headline (target > chosen pacing >
   ceiling).

   **Follow-up (2026-08-19): bounded, prediction-only anaerobic capacity
   above LT2 for short events.** Even after the fixes above, the user
   reported the SAME issue persisting at its root: predicted avg HR for
   Askerspurten (a hilly 10k, actual finish 42min) came out nearly
   identical to Saksumdal (~2x longer), despite being able to hold a much
   higher pulse for an all-out 10k. Traced to `ceiling.ts`'s
   `sustainableFraction` hard-capping the duration-decay curve at
   `lt2Fraction` for EVERY duration, including durations far shorter than
   what LT2 (a ~60-minute-effort concept) represents -- with this
   athlete's fitted curve (f0=0.94, fInf=0.38, tau=250min,
   lt2Fraction=0.83), the natural decay from f0 doesn't cross back below
   lt2Fraction until ~55 minutes in, so any race under that gets capped at
   essentially the same value. Confirmed via `pacingFit.ts:636-647` that
   this cap is load-bearing for the tau/fInf FIT itself (letting a
   candidate fInf reach lt2Fraction makes the fit's search region
   unidentifiable) -- not a bug to just delete.

   **Fix:** new `src/model/anaerobicReserve.ts` -- a bounded, monotonic
   (spend-only, no W'-balance recovery/reconstitution modeling) reserve of
   extra work above the LT2-capped ceiling, in kJ/kg (critical-power-
   literature convention; W' for a real 70kg runner is typically
   ~15-30kJ, ~0.2-0.4kJ/kg), gated by a closed-form crossover duration
   derived from the athlete's own f0/fInf/tau/lt2Fraction. Kept
   structurally isolated from the fitting pipeline (never imported by, or
   importing from, `pacingFit.ts`/`hrCalibration.ts`/`workAccumulation.ts`
   -- same restated-defaults-locally discipline those three already use).
   Threaded through `solver.ts`'s `simulate()` exactly like glycogen
   state. All three public entry points
   (`findSustainableTheta`/`findThetaForTargetTime`/`findFlatPacedFinishTime`)
   gate on a CLEAN (reserve-stripped) duration estimate first and only use
   the reserve-enabled inputs when that estimate doesn't exceed the
   crossover -- verified this needed per-function handling, not one shared
   gate: `findThetaForTargetTime` calls `simulate()` directly at three
   points that don't route through `findSustainableTheta`'s own gate, and
   classifying by a `theta=1` probe (rather than the real converged
   answer) would misreport a long ultra that bonks quickly at theta=1 as
   "short." This gives an EXACT guarantee, not just a small-diff one: a
   long race's result with a reserve configured is byte-identical
   (`toEqual`) to without one, because the long-race path always resolves
   to literally re-invoking the same core logic with the field stripped --
   directly tested (18 new tests across `anaerobicReserve.test.ts`,
   `solver.test.ts`, and one in `finishTimeRange.test.ts` covering the
   bootstrap-CI call site), plus manual/Playwright confirmation (a 6.2km
   test course's Theoretical ceiling sped up from 28:00 to 27:38 with a
   0.3kJ/kg reserve enabled, "100% effort" sublabel unchanged since theta
   itself doesn't move, only the ceiling it multiplies). Manual entry only
   in Settings ("Extra effort for short races", plain-language per this
   app's copy standard) -- auto-fitting from race data, and full
   W'-balance recovery modeling for mid-race surges, both explicitly
   deferred as real but separate future work, not attempted here.

   **Follow-up (2026-08-20): reserve removed -- wasn't the actual lever,
   and the real gap is inside the HR calibration itself.** User reported
   the anaerobic reserve "doesn't work very well ... I have no idea what a
   sane value would be," and still wanted avg predicted HR for a 10k
   around LT2, not ~10bpm under. Root-caused with real numbers instead of
   more modeling: `reserveCrossoverMin` for this athlete's fitted params
   (f0=0.94, fInf=0.38, tau=250min, lt2Fraction=0.83) computes to ~55min --
   longer than the 42min race in question, so `sustainableFraction` is
   *already* flat at the LT2 cap for the entire race, and the reserve
   never activates. It was never the right tool for this complaint.
   Removed entirely (`anaerobicReserve.ts` deleted, `solver.ts`'s
   `SolverInputs.anaerobicReserve`/threading/gating removed, UI field
   removed, tests removed) -- 463 tests pass (back to the pre-reserve
   baseline count), `tsc -b` clean.

   Real cause, confirmed via a leave-one-out check against 322 cached real
   activities (not synthetic data): at theta=1 on a fully LT2-capped
   segment, `effortFraction = grossPower/ceiling` is exactly 1.0 by
   construction -- the same effortFraction the LT2 anchor itself
   represents. So displayed HR at full effort is literally
   `calibration(1.0)`. `THRESHOLD_ANCHOR_WEIGHT_FRACTION = 0.25` blends
   the anchor into the SAME regression as the pooled race data rather than
   forcing the line through it, so the fit doesn't reproduce the athlete's
   own entered LT2 HR at effortFraction=1.0. Measured: production predicts
   about 5bpm below the entered LT2 HR at ef=1.0 -- a real calibration
   gap that (since Askerspurten runs close to LT2 effort throughout) shows
   up as a near-uniform ~10bpm bias across the whole race (bias≈MAE≈
   -10.06bpm on Askerspurten's own splits, leave-one-out).

   Tested four candidate fixes, all validated the same way (leave-one-out
   MAE + bias against Askerspurten/Ecotrail 80/Soria Moria, using the
   athlete's real cached Strava data, not synthetic points):

   1. **Full anchor lock** (force the regression through the LT2 point
      exactly, fit only the slope from pooled data): halves the
      Askerspurten gap (predHR@ef=1.0 exactly 165, bias -10.06→-4.42bpm)
      but measurably worsens Ecotrail 80 (MAE 24.49→28.91bpm, bias
      +9.92→+14.61bpm) -- pivoting the line around the high-effort end
      pulls the low-effort end away from where the long-only + start-trim
      fixes (this section, earlier) tuned it. A real tradeoff, not a free
      win -- surfaced to the user rather than silently picked.
   2. **A non-linear (piecewise) fit**, user's own suggestion after seeing
      the straight-line tradeoff: identical to today's line below a knot
      (weighted-median effortFraction of the pool), bent to hit the LT2
      anchor above it -- built specifically to guarantee zero change to
      well-supported low-effort predictions. Landed within ~2bpm of the
      plain full-lock result on all three races; no better. Root cause:
      individual SEGMENTS within a long ultra (a steep climb) legitimately
      reach near-max effortFraction too, so a curve keyed on effortFraction
      alone can't cleanly separate "short race" from "long race" data --
      the separation would need to be duration-of-sustained-effort based,
      a bigger redesign not attempted.
   3. **Recovery-point downweighting** (user's idea, second implementation
      after the first version's bug was caught before shipping): flag a
      point where smoothed power has dropped well below its own trailing
      3-minute peak WHILE heart rate is still near ITS OWN trailing peak --
      the literal HR-decay-lag signature (power fell, pulse hasn't caught
      up) -- and downweight it to 15% in the fit. (A first attempt that
      tested only the power-drop half of the condition, without the HR
      condition, was a selection-bias bug in disguise: it deleted genuine
      settled-easy-running data too, not just lag artifacts, and produced
      a misleadingly dramatic "fix" that didn't survive the corrected
      detector.) With the real two-part detector: only 7.4% of pooled time
      flags, Askerspurten's bias improves (-10.06→-6.30bpm combined with
      the anchor) but its own bin-to-bin MAE gets slightly worse (10.06→
      14.18bpm, more spread), and Ecotrail 80 still costs (MAE 24.49→
      26.44bpm). A real, smaller, honest effect -- not an escape from the
      same short/long tension, just a different lever on it.
   4. **Admitting short "hard session" training runs whole** (not just
      confirmed races) into the pool, to give the near-LT2 end real
      support instead of a single lab point -- the user's original
      intuition ("don't we want a spread of intensities?"). Tested
      properly per an early correction: whole sessions (reps AND
      recoveries together) through the SAME early-window/start-trim/
      smoothing path real races use, gated by session-level admission
      (duration + a genuine CONTIGUOUS near-max streak, not accumulated
      scattered minutes -- the first version of this gate admitted 148 of
      157 candidate sessions, i.e. almost every ordinary trail run,
      because 5+ min of scattered >=0.85-effort readings turns out to be
      common on hilly terrain, not exclusive to real interval work).
      Every variant tried -- unrestricted admission, a stricter
      contiguous-streak gate, and a THRESHOLD_ANCHOR_WEIGHT_FRACTION-style
      total-weight cap on the admitted sessions (the fairest, most bounded
      version) -- either degraded the long races, produced a result that
      flipped sign depending on the arbitrary admission threshold (helped
      Askerspurten at one setting, hurt it at another, with no principled
      way to choose), or hit outright numerical instability (predicted HR
      at LT2 swinging to <0bpm or >80,000bpm from a near-zero regression
      slope on an ill-conditioned narrow-band-heavy sample). This
      reproduces, on this athlete's own real data, the exact swamping
      failure mode `poolIndicesInformativeAtReference`'s long-only
      restriction was originally built to prevent (see this section's
      earlier "long-only" history) -- confirms the gate is doing real
      work, not proof the underlying intuition is wrong, just that this
      pooling mechanism can't safely admit short data without it.

   **Not yet shipped as of that writing.** All four options above were
   measured against real data via ad-hoc scripts (not committed) rather
   than implemented in `hrCalibration.ts` -- the reserve removal was the
   only code change from that investigation that had actually landed.

   **Follow-up (2026-08-21): shipped, but as a fit-axis rework, not one of
   the four candidates above.** Continued investigating with real cached
   Strava data (322 activities) and charts (GPS-spike-filtered raw power
   vs. HR, recovery-lag downweighted). Two findings changed the direction
   entirely:

   1. **`lt2Fraction` accuracy turned out to be a red herring for the
      predHR@LT2 gap specifically** -- sweeping it 0.75-0.93 moved
      predHR@LT2 by ~1bpm. Root cause: the LT2 anchor's own effortFraction
      is `lt2Fraction / sustainableFraction(0, ceilingParams)`, i.e. the
      same value divided by itself, always exactly 1.0 regardless of
      `lt2Fraction`'s accuracy -- and separately, ~90% of the pool's own
      fit-eligible weight comes from points already past their race's own
      local tau-decay crossover, where `lt2Fraction` isn't even part of
      `ceilingPower`'s calculation (the `Math.min` cap doesn't bind there).
      VO2max, by contrast, moved predHR@LT2 a lot (over 30 bpm across a
      16 ml/kg/min sweep) -- but that's a measured physiological input, not a
      free knob to reverse-engineer from HR residuals (same objection as
      the LT2-cap-during-prediction question below), and the sweep wasn't
      even self-consistent (varied VO2max while holding a pace-derived
      `lt2Fraction` fixed, which in reality would move with it) -- flagged,
      not acted on.
   2. **Fitting effortFraction (power/ceiling) against HR was itself the
      weaker choice of dependent variable.** Apples-to-apples on the same
      cleaned pool (GPS-spike-filtered, recovery-lag-downweighted,
      recency-weighted): weighted R², effortFraction~hr = 0.077, raw
      power~hr = 0.49 -- raw power explains **six times** more of HR's
      variance. Two real, additive causes: (a) `effortFraction` divides by
      a ceiling that follows a fitted `tau`/`fInf` decay curve that doesn't
      perfectly track this athlete's true within-race fatigue, injecting
      elapsed-time variance HR doesn't share; (b) `effortFraction` is
      bounded near 1.0 by construction (power can't much exceed its own
      ceiling), so points saturate near the top regardless of what HR is
      doing there, losing resolution exactly where LT2-effort predictions
      need it most. Physiologically this also matches the more direct
      causal chain -- HR tracks something close to absolute metabolic
      demand (~oxygen consumption, which terrain-adjusted power already
      approximates), not a ratio against a modeled, decaying capacity. An
      explicit HR-drift term (elapsed-time predictor) was tried and
      rejected: its fitted coefficient came out negative (opposite sign
      from real cardiovascular drift -- a confound with the pacing-decay
      curve, not genuine drift signal), and even with it added the fit
      still underperformed the plain two-parameter version.

   **Shipped**: `hrCalibration.ts` rewritten to fit
   `heartRateBpm = intercept + slope * grossPowerWPerKg` directly (not
   inverted from a power~hr fit -- direct is the natural direction for the
   actual use case, predicting HR from a planned/simulated power), locked
   exactly through the athlete's own lab-measured LT2 pace+HR when
   available (`lockThroughLt2`) rather than blended at 25% weight. Full
   lock was re-validated leave-one-out against all three target races
   (Askerspurten/Ecotrail 80/Soria Moria) on the new power axis and, unlike
   the old effortFraction axis, showed **no tradeoff** -- MAE improved on
   all three simultaneously (12.4/26.2/36.6bpm -> 6.6/6.7/6.7bpm), landing
   at a consistent, small residual rather than one race winning at
   another's expense. LT1 and fat-ox points still blend in (not locked) at
   the same `THRESHOLD_ANCHOR_WEIGHT_FRACTION=0.25` the old fit used.
   Recovery-lag downweighting and GPS-spike filtering (both validated
   in-session but never shipped before now) are folded into this same
   rewrite, since they touch the identical sample-collection code being
   replaced anyway. `chartData.ts`/`App.tsx`'s HR-estimate and calibrated-
   power-from-HR paths simplified accordingly (no ceiling division needed
   at all once the fit is in power terms). `formInputs.ts`'s
   `hrEffortCalibrationSlope/Intercept` renamed to
   `hrPowerCalibrationSlope/Intercept` (semantics changed -- old stored
   values would silently mispredict if reused under the old field names).
   `pacingMarginFit.ts`'s `computeChosenTheta` still needs a ceiling-
   relative theta for its own duration-based margin fit, so it now
   converts explicitly (`predictPowerFromHr` then divide by that point's
   own `ceilingPower`) rather than reading effortFraction straight from the
   calibration. 466 tests pass (up from 463 -- new coverage for GPS-spike
   filtering and recovery-lag downweighting, neither of which had
   production tests before since neither had shipped), `tsc -b`/`npm run
   build` clean.

   **Separately raised and answered, not acted on further:** why does
   `sustainableFraction`'s LT2 cap apply during *prediction*, not just
   fitting? Because `f0` (the value the cap holds the curve flat at near
   t=0) is never actually fit from data anywhere in this codebase --
   `pacingFit.ts`'s own header doc confirms it's structurally
   unidentifiable from a single race's observable data (the cap hides
   whatever's above it, and fitting f0/fInf jointly from within-race
   slopes is scale-invariant). Uncapping it during prediction would expose
   an arbitrary, never-validated constant (0.94) as if it were measured
   capacity -- the same failure mode that motivated removing the
   anaerobic-reserve feature above. Genuine above-LT2 short-race modeling
   would need `f0` (or something like it) to actually be fit first; out of
   scope here.

### Open questions

**Resolved with the user (2026-07-23):** segmentation also breaks on a
walk/run gait change (not just grade-sign/surface); surface starts at the
full Valhalla vocabulary, not binary; minimum segment floor starts at
~100m/~30s, whichever binds first. All three folded into the sections
above.

Still open:

- Segmentation's same-signed-run-with-hysteresis reading of "monotonic in
  grade" — flag if a stricter definition was actually meant.
- Whether `E_hard`/W′-balance's own extra parameters (LT2 power for the
  clamp, W′-balance's recovery time constant) get fit jointly with the
  slowdown regression or fixed from the athlete's already-configured
  LT1/LT2 inputs first — leaning toward fixing them (same "hold the
  lab-measured constants, fit only the latent coefficient" regularization
  discipline §13 already confirmed this project follows), but not decided.

---

## 15. Future work: adaptive training plan for a target race

**Goal** (user request, 2026-10-19): add a module that builds a training plan
for a target race and *adapts to the athlete*: to how much they actually
train and to how their body responds to it. Built for this athlete first, but
designed to scale to other athletes, so **every per-athlete parameter must be
fitted automatically** rather than hand-tuned. Nothing in this section is
built yet.

**Priorities (user, 2026-10-20):** the point of the module is **a safe
progression that keeps improving the athlete within a fixed weekly time
budget**. Adjusting to HRV, resting HR and sleep is secondary and is built
only once the rest works (build stage 7).

Inputs to this design: §12's research (especially Q3), the user's
experience with commercial adaptive plan apps, and a short literature pass
on HRV-guided training, load→performance models and tapering. A detailed
analysis of one such app was done in a separate session and is kept outside
this repo, on purpose: it isn't ours to publish. This section only uses
public concepts (TrainingPeaks' Performance Management Chart, published
studies) and the user's own training data.

### What existing plan apps do

The common pattern, public since TrainingPeaks' Performance Management
Chart: daily load scores (often a mechanical/running score and a
cardio/HR score), a fixed-constant 42-day EWMA as "fitness" (CTL) and a
7-day EWMA as "fatigue" (ATL), weekly targets expressed as a ramp in CTL
points per week, phases counted back from a priority race (base, sharpening,
taper), regular deload weeks, and a race-readiness score comparing CTL to
what the race needs. Strava's Fitness & Freshness follows the same model.
Nothing in it is fitted per athlete.

**Weaknesses seen in practice, which this design should avoid:**
1. *No response to how the body adapts.* The ramp is the same fixed number
   for everyone, whether fitness is actually improving or not. That is the
   gap the user wants filled.
2. *Race days inflate fitness.* A 26 h race is a huge single-day load, and
   an EWMA of it pushes CTL up by around 45% in one day. Recovery weeks
   scaled off that inflated number come out far too big.
3. *The plan prescribes its own spikes.* A race-simulation week can put most
   of the week into one session far beyond the longest run of the previous
   30 days. That is the "large spike" bucket in Frandsen et al. 2025
   (hazard ratio 2.28).
4. *Readiness ignores the course.* Bands that depend on race duration alone
   give two 14 h races with very different terrain the same target.
5. *Non-compliance stalls the plan silently.* When targets are anchored to
   current CTL and the athlete completes only part of each week, CTL stays
   flat and the plan repeats the same week without saying why.

### Literature pass (2026-10-19)

- **Banister / fitness–fatigue stays rejected as the *response model*** (§12
  Q3: non-identifiable time constants, the fatigue term doesn't improve
  cross-validated prediction). The alternatives in the recent literature are
  mostly statistical regressions of performance on load features (elastic
  net, PCR, random forests in Imbach et al. 2022's elite comparison) or
  multi-dimensional extensions of the same impulse-response idea (Kontro et
  al. 2025 preprint). None is clearly better for individual athletes. This
  supports §12's conclusion: keep the response model simple and regularised.
- **A fixed-constant EWMA is still fine as a *load ruler*.** The distinction
  matters: TrainingPeaks-style apps use a 42-day EWMA as an accounting unit for
  prescribing and guarding load, without fitting its constants or claiming it
  predicts performance. That use doesn't suffer from the identifiability
  problem, because nothing is fitted.
- **HRV-guided training.** Meta-analyses find a small positive effect on
  VO2max (ES ≈ 0.40, PMC7663087) and a medium effect on submaximal markers
  (g ≈ 0.30; performance and VO2peak effects small and not significant). They
  also report *fewer non-responders*, which is the relevant benefit for an
  adaptive plan. Standard practice (Plews et al.; Heikura 2015 RCT) is a
  **7-day rolling average of ln rMSSD compared against an individual
  "smallest worthwhile change" band**. The daily value is too noisy (CV about
  14.5% daily vs 6.7% for the 7-day average).
- **Spikes.** Frandsen et al. 2025 (BJSM 59(17):1203; 5,205 Garmin runners).
  A single run more than 10% longer than the longest run of the previous 30
  days raises overuse-injury hazard: HR 1.64 for 10–30%, 1.52 for 30–100%,
  2.28 for more than 100%. Weekly ACWR and week-to-week ratios showed *no*
  positive association. The study measures distance only, with no
  elevation.
- **Taper** (secondary sources, not checked against primary papers):
  Bosquet et al. 2007's meta-analysis points to about 2 weeks with 41–60%
  volume reduction while keeping intensity and frequency. Smyth & Lawlor
  2021 (158,000 recreational marathoners' logs) found a strict 3-week taper
  best. Verify both before hard-coding numbers.
- **Per-run fitness from HR vs output.** Decoupling and HR-to-speed
  relationships are standard practice and track marathon performance at
  population scale (2022 Sports Medicine study, 82,000 runners), but they are
  only valid on steady efforts. No peer-reviewed validation of wearable-derived
  indices was found, so this app must validate its own index (stage 2).

### Data-source constraints (affect scaling, not the build order)

- **Strava API agreement (Nov 2024).** Data may be shown only to the athlete
  it belongs to, and may not be used in "artificial intelligence models".
  Later reports (2026) say Strava wants written guidance before API data is
  used in AI systems. Whether a per-athlete statistical fit counts is
  unsettled. **Pooling athletes** (population priors fitted from other users'
  Strava data) is the riskier use. Until Strava clarifies, population priors
  come from published values and from the athlete's own data, or from data
  the athlete uploads directly (FIT/GPX files, Garmin).
- **Scaling needs server-side storage.** The run library is per-browser
  IndexedDB holding only selected runs. Training load needs *every* session,
  non-running ones included, ingested as it happens (Strava webhooks). Build
  stages 1–5 against a storage interface on the existing local cache; move
  it server-side at stage 7.
- **Health data** (HRV, resting HR, sleep) comes from a source-agnostic daily
  record, `{ date, lnRmssdNight, restingHr, sleepHours, source }`. Garmin
  (official Health API, or personal workarounds), Apple Health / Health
  Connect, other wearables or manual entry can fill it. Use the raw nightly
  values, not vendor scores (sleep score, HRV status, Body Battery): those
  formulas are unpublished and differ by device.

### Design

Five layers, each kept separate from the pacing model. The plan module
*reads* fitted athlete parameters and calls the solver; it never adds terms
to `CeilingParams` (see the `ceiling.ts` / `pacingFit.ts` boundary). New code
goes in `src/plan/`.

1. **Load ledger (no fitting).** One row per day, with two channels:
   - *metabolic load*: the Minetti segment model's energy above a resting
     baseline, intensity-weighted (relative to LT2) so it plays the role of
     Cardio/TSS. Non-running sessions use an HR-based TRIMP from the activity
     summary.
   - *mechanical load*: `runningImpact.ts` per run, plus the descent
     exposure that `descentImpact.ts` already computes, kept as its own
     sub-channel for eccentric load.

   Fixed-constant 42-day and 7-day EWMAs per channel serve as the ruler.
   **Races and other outliers are capped** in the EWMA used for prescribing:
   their full load is recorded, but the input is limited to 1.3× the
   biggest (capped) day of the previous 30 days, so a race counts as at most
   one progression-sized long run (see stage 1 results for the exact rule).
   This avoids weakness 2. Validate the ledger against an existing app's
   weekly scores for the same training (done privately, outside this repo).
   The scales needn't match, but the ledger must beat trivial baselines
   (km or hours times a constant).

2. **Per-run fitness index (new; nothing in the code measures this today).**
   `vo2MaxEstimate.ts` only works on 20–90 min hard efforts, and the pooled
   ceiling/HR fits only use runs of 250+ minutes, so easy runs, which are
   most of the log, produce no fitness value. Proposed index: **pace-derived
   power at a reference HR**. Take each run's steady stretches (reusing
   `hrCalibration.ts`'s smoothing, early-window restriction and
   steady-stretch gating) and regress smoothed power on HR within that run.
   Read off power at a fixed reference HR, e.g. 75% HRR. Hard efforts and
   races add VO2max anchors through §12's inverse-variance fusion. Must be
   validated before anything builds on it: test–retest noise on similar easy
   runs, sensitivity to heat (cardiac drift) and terrain, and whether its
   trend leads race results. If its noise is not well below the 4–10%
   training effects §12 Q3 cites, this layer fails and the plan falls back to
   fixed ramps (like existing apps).

   **Threshold pace and HR, kept current from hard efforts** (user request,
   2026-10-21). The metabolic channel's IF, the plan's intensity zones and
   the fitness index's reference HR all hang off one threshold. Today it's
   the athlete's lab LT2 (a lactate profile, LT2 taken at RER 1.00 by
   interpolating between stages), entered as pace and HR. The athlete's
   own values live in the gitignored `athlete.local.json`
   (`scripts/athleteProfile.ts`), not in this repo. A lab value goes stale:
   a recent 10 km race is one newer anchor.
   Proposal: every race or workout with a 20–60 min near-maximal stretch
   (`vo2MaxEstimate.ts`'s 20–90 min window already finds these) gives a
   threshold estimate. Grade-adjusted power over the stretch, scaled to a
   60 min equivalent with the existing duration curve, gives threshold
   pace on the flat. Mean HR over the stretch's second half gives
   threshold HR. Each estimate goes into §12's inverse-variance fusion with
   the lab value, time-decayed (60–90 day half-life), so a new race moves
   the threshold and an old lab test fades. Threshold HR also re-anchors
   `hrCalibration.ts`'s lab-derived LT2 point. Easy runs never lower the
   threshold. Only a hard effort can, or the decay when none happens for
   months. Shown to the athlete as pace and HR with the date and source
   ("from Askerspurten, 17 Sep"), since a moved threshold changes every
   load number after it.

3. **Response model (the adaptive part).** Track the fitness index with §12's
   time-decayed weighting (60–90 day half-life). Fit **one per-athlete
   responsiveness**: the slope of the index's change over 3–6 week blocks
   against the block's mean load ramp. Shrink it toward a prior (published
   values first; a population fit only if the Strava terms allow it). The
   athlete's fit moves away from the prior as evidence accumulates. Do not
   fit EWMA time constants. Evaluate with the leakage-free backtest harness
   (`scripts/backtestLeakageFree.ts`): does the fitted model predict the next
   block's index change better than "same ramp for everyone"?

4. **Plan generator.** Works back from race day:
   - *Target load*: the chronic load at which past races of comparable
     *course* (duration, climb, descent) went well, rather than
     duration-only bands. Course-specific readiness (stage 5) replaces this
     once it exists.
   - *Ramp*: weekly target change in chronic load, in absolute load units,
     starting from the common TrainingPeaks-style guidance of a few CTL
     points per week (in this ledger's units) and then scaled by the athlete's fitted responsiveness. Good responders
     get the planned ramp; flat responders get an earlier deload or a change
     of stimulus instead of more load.
   - *Phases*: base → specific → taper. Deload every 3–5 weeks, sooner when
     the response stalls or recovery markers are down (layer 5). Taper length
     and reduction come from the literature above, checked against
     primary sources first.
   - *Session guards*: **no prescribed session longer than about 1.1× the
     longest run of the previous 30 days** (avoids weakness 3). Frandsen's
     reference group was runs ≤ 10% longer, and the 10–30% bucket already
     had HR 1.64, so a looser guard would be a deliberate trade-off, not
     "following Frandsen". Frandsen measured distance only. Applying the
     guard to mechanical load or time as well, since trail time and climb
     matter, is this design's extrapolation. 1.1× is workable: a 2 h long
     run reaches about 4 h in 7–8 steps (log 2 / log 1.1 ≈ 7.3), i.e. within
     a normal build if each step is a week or two. Race-simulation sessions
     are reached by stepping up to them this way.
   - *Guard reference after a race* (from a spike analysis of the user's
     Strava history and a variant test on this cache, 2026-10-21). Recovering from a race doesn't make it the new long-run
     reference. With the race in the 30-day window, the raw Frandsen rule
     was blind to the lead-up to the one injury in the data (autumn 2025). The 28.5 km road run
     on 19 Oct 2025 was +53% by distance over the longest non-race run of
     the previous 30 days, but −75% against the 113 km ultra.
     Design for the guard:
     - Check per run, not per-day sums. Use the longest *non-race* run in
       the window, on both distance and duration: the 19 Oct run was +53%
       by distance but only +15% by time (road vs trail).
     - Detect races by size, not by name. A run is a race when it is more
       than 2× its reference (the rule built below), or carries Strava's
       `workout_type` race flag, which `api/strava` doesn't pass through
       yet. That works for any athlete. `spikes_races.py`'s keyword list
       doesn't.
     - Keep the window at 30 days. A 60-day window steadies the comeback
       after a race, but on this history it hid the 19 Oct 2025 run
       (ratio 0.99–1.09 instead of 1.16–1.28).
     - Built into `capSpikes` (user decision, 2026-10-21): a *race*, a day
       more than 2× its reference (Frandsen's "large" bucket), counts toward
       later references at only 1.1× that reference, so afterwards the
       allowance is the longest pre-race training day plus one 10% step.
       Smaller capped days still count at their capped 1.3× size. Letting
       every capped day count at 1.1× froze the spring 2025 build: 24 → 32 km
       runs kept being capped against an ever-smaller reference. Nothing in
       the first 30 days of a history is capped, because the reference there
       is only the first few easy days. `spikeReferences` exposes each day's
       reference for the guard. With one injury in the data, this isn't
       validated. It's the conservative choice.
     - No per-run or per-day rule caught a week of steep trails in Oct 2025
       (steep trails, 40–64 m/km). A steep-downhill (< −17%) 7-day :
       42-day load ratio would have been high for 11 days in a row.
       **Steep descent added to the ledger (2026-10-21):** `steepDescentM`,
       descent on segments steeper than −17% (`steepDescentMeters` in
       `descentImpact.ts`). Its main job is the dose: it is what design
       point 1 of "Muscular durability" progresses, now that no measured
       durability index steers it. On this history, since 2024:
       - Its own 7-day : 42-day ratio was above 1.5 for 12 days running
         from 10 Oct 2025, above 2 for 7 of them, ending the day of the
         19 Oct run. But the ratio passed 1.5 in 26 episodes and 2
         in 16, almost all without injury. One injury, so a warning sign at
         best, not a validated guard.
       - Against the day guard (each day vs the biggest of the previous
         30), 43 days were above 1.3×, many of them 10–35× a reference of
         about 10 m, from road-running months when one trail run is a
         "spike". So the per-session steep-descent guard needs an absolute
         floor (an allowance any athlete can take, e.g. 100–150 m) before
         the multiple applies; the floor is a guess, to set in stage 4.
       - Summary-only activities estimate it from gain and gain per km,
         about 47% error: a summary can't tell trail from road.
   - *After a race*: recovery weeks, scaled to the race, before the build
     resumes: an easy week well below maintenance, then a week near
     maintenance (7 × chronic level), then the build. They scale off the
     capped chronic level, not the race-inflated one (weakness 2). Their
     number grows with the race's size against the reference (a 10 km race
     needs none, a 100 km+ race about 2 easy weeks then 1 near
     maintenance), a starting rule to
     check against primary sources on post-ultra recovery before building.
     Descent and long-run length restart from the post-race spike reference
     above, not from the race.
     *Built 2026-10-26 (user request: a forced break, then a gradual return):*
     days with no running and no strength after the race (restDaysAfter:
     none under 90 min, 3 days to 4 h, 5 to 10 h, 7 beyond; an assumption
     from Millet et al. 2011, where nerve and muscle function after a 166 km
     mountain ultra were mostly back by day 9 and fully by day 16, and the
     clinical advice of at least 3 days off after a marathon), then the easy
     and maintenance weeks. A race is a 2x spike, a run the athlete
     confirmed as a race, or a run on a goal race's date (also earlier goal
     races, kept when the next is set), whatever its size. After the goal
     race the plan is its recovery only ("recovering"), and it re-plans the
     day after the race so the days off show at once. Recovery weeks with no
     strength still fade the strength ramp.
   - *Re-planning*: after every synced activity. When actual load stays below
     plan for two or more weeks, say so and offer a lower-ramp plan instead
     of silently repeating the same week (weakness 5).
   - Sessions are prescribed in load units and converted to time/distance on
     the athlete's own terrain.

5. **Readiness and recovery.**
   - *Course-specific readiness*: run the solver on the race GPX with the
     athlete's current fitted parameters, and again with the parameters
     projected to race day under the plan. This gives predicted finish time
     and bonk risk instead of a duration band (weakness 4). It is the main
     thing Grade Runner can do that duration-band readiness can't.
   - *Recovery modifier*: 7-day rolling ln rMSSD vs the athlete's
     smallest-worthwhile-change band, plus resting HR against its baseline.
     Below band → move intensity to later in the week or pull the deload
     forward. In band → train as planned. Optional: the plan must work
     without any health data.

### Time budget: training an ultra on limited hours

**User constraint (2026-10-19):** family commitments limit training to a
fixed weekly time budget (a suggested program used a 5 h/week cap). The plan
must treat **hours as a hard constraint**, not an output. Nothing in the
literature found supports 5 h as a specific number; it is a constraint, not a
recommendation.

What the evidence says (literature pass, 2026-10-19):
- **Volume vs ultra performance is mixed.** Weekly volume predicts
  performance in small studies of elite 100 km and 161 km mountain runners,
  but in 79 recreational 24 h runners neither training volume nor
  anthropometry was associated with race distance; marathon PB was the
  strongest predictor. So volume helps, but for a recreational finisher it
  is not the only lever.
- **Intensity is what holds fitness when volume is cut.** Spiering et al.
  2021 (review): endurance performance is maintained for up to 15 weeks with
  as few as 2 sessions per week or a 33–66% volume reduction, *if intensity
  is kept*. It says nothing about building an ultra-specific base, and the
  authors say data for athletes is insufficient.
- **Intensity distribution under a time cap.** The search found no trial
  of polarized vs pyramidal distributions in *time-limited* recreational
  runners. A randomized trial in recreational marathoners exists (linked
  below), but its results were not read. One 10 km trial is still in
  progress. The trained-athlete evidence leans polarized. Treat the split as a default to refine, not a finding.
- **Eccentric/downhill conditioning can be bought efficiently.** The repeated
  bout effect: one downhill session protects against muscle damage from the
  next, and trail runners who do regular downhill intervals show less
  strength loss after downhill running (exploratory 2026 study). Downhill
  speed loss late in races separates top trail ultra performers. This is a
  time-efficient way to build the "mechanical" channel that intensity alone
  doesn't cover.

Design consequences:
1. **The budget caps hours; progression comes from load *density*.** With
   hours fixed, the ramp in layer 4 comes from more load per hour: more climb
   and descent per session, a higher share of steady/threshold work, downhill
   repeats. Rough scale in this ledger's mechanical units: easy running is
   about 60–70 per hour, so 5 h/week of easy running supports a chronic
   level of about 45–50, roughly 70% of the user's level before SMVE.
   Threshold-pace running is only about 1.4× as dense, and nobody trains at
   threshold all week. **So a 5 h cap probably can't reach the chronic
   level of the user's previous long-ultra builds.** Density narrows the gap; it does not promise to close
   it. Layer 5a's job is to quantify the cost as a predicted finish time.
2. **Long-run share.** Under a small cap the long run is a large part of the
   week. The 30-day spike guard (≤ about 1.1× the longest recent run) still
   applies. A **budget-borrowing** option lets the athlete trade hours between
   weeks (e.g. a 7 h week before a 3 h week) with the athlete's consent, so
   the longest runs can grow without breaking the weekly average.
3. **Per-day availability**, not just a weekly total (e.g. weekdays 45 min,
   one weekend slot of 2–3 h), because what fits in each slot decides the
   sessions.
4. **Strength work** (1–2 short sessions per week) is in scope as a scheduled
   item even though it adds no running load, since minimal-dose strength
   maintenance is well supported (same review).
5. **Honest feasibility.** The course-specific readiness (layer 5a) runs the
   solver with the parameters projected under the capped plan. If the goal
   race is out of reach within the budget, it says so and shows the predicted
   finish time, rather than quietly prescribing more hours.

### Muscular durability under the time cap

**User direction (2026-10-20):** when hours are capped, keep the legs getting
stronger, because muscle damage is what slows people down in mountain
ultras.

What the evidence says (literature pass, 2026-10-20):
- **Muscle damage limits pace more than it causes dropouts.** A 2026
  systematic review finds substantial muscular and neuromuscular stress in
  trail running, worst in races with heavy eccentric (downhill) loading, and
  leg strength falls steadily over an ultra. Finishers of 161 km races cited
  muscle pain, blisters and exhaustion as limiting performance more often
  than non-finishers did. Dropouts, though, are led by nausea/vomiting (about
  16–23% depending on the survey), missed cutoffs and injury, so durability
  work must not crowd out fuelling and gut training.
- **Pre-race strength isn't clearly protective.** A review of ultra runners
  found little relationship between baseline strength, strength loss during
  the race and performance. "Stronger legs, less damage" is plausible, not
  shown.
- **Downhill running is the most specific countermeasure.** The repeated
  bout effect: a prior downhill bout reduces soreness, creatine kinase rise
  and the running-economy loss after the next one. Trail runners who do
  regular downhill intervals show less strength loss after downhill running
  (exploratory 2026 study). Top trail ultra performers lose less speed on
  late descents.
- **Heavy strength training is the cheapest in time.** 2022 meta-analysis
  (22 studies, distance runners): heavy resistance training improves running
  economy slightly (g = −0.32), more with near-maximal loads; plyometrics
  alone trivially (g = −0.13). The closest durability evidence is one RCT
  (Zanini et al., 28 well-trained men): strength + plyometrics raised time
  to exhaustion by 35% (vs −8% endurance-only) and kept economy better at
  90 min. No trial shows lifting reduces muscle damage in a trail race.
  Tendon stiffness needs about 8 weeks of consistent loading to adapt, so
  start strength work early in a build.
- **Uphill work is mostly metabolic.** Climbing is concentric and causes
  little damage. It is dense metabolic load and race-specific for mountain
  courses, but it is not the eccentric countermeasure.

Design consequences:
1. **Descent is its own progressing target.** Layer 4 schedules weekly
   descent metres (and descent per session) as a separate progression
   alongside load, starting from the athlete's recent level. The same
   spike rule as the long run applies: no session's descent much beyond the
   largest of the previous 30 days (about 1.1×). Applying Frandsen's rule to
   descent is this design's extrapolation; Frandsen measured distance only.
   Downhill-focused work is placed inside existing runs (e.g. descent repeats
   in an easy run) so it costs little extra time, and is reduced in the last
   1–2 weeks before the race.
2. **Strength is scheduled, not counted as running load.** Two short heavy
   sessions per week (about 20–30 min each: squats, lunges or step-ups, calf
   raises; low reps, heavy load), planned from the start of the build because
   of the 8-week tendon timescale. The athlete chooses whether strength time
   counts inside the weekly budget or alongside it. The plan only records
   whether sessions were done; it does not try to model strength gains.
3. **Measure durability, so the plan can tell whether it works.** A
   per-athlete durability index from the run history: how much *descent*
   speed (and grade-adjusted pace) falls in the second half of long runs and
   races compared with the first half, at similar grades. The scripts that
   study late-run fatigue (`scripts/diagSurgeLossAsFatigueSign.ts`,
   `diagEarlySurgesVsFatigue.ts`) and `descentImpact.ts`'s descent exposure
   are the starting point. This sits next to layer 2's fitness index:
   fitness says whether the engine improves, durability whether the legs
   hold up. Like layer 2, it must be validated (noise vs real change) before
   the plan acts on it.
4. **"Keep improving within the cap" is checked, not assumed.** When the
   weekly budget binds, layer 3's response model tracks both indices. If
   fitness stops rising, the plan shifts the cap's hours toward density
   (climb, threshold work); if durability stalls, toward descent and
   strength; if both stall, it schedules a deload or a change of stimulus
   rather than more of the same. Layer 5a reports what that means for the
   predicted race finish time.

### Route suggestions for key workouts

**User request (2026-10-20):** suggest a route for a prescribed workout,
e.g. a session needing a given descent, the long run, or other key
sessions, based on the athlete's own route heatmap and trails nearby.

Grade Runner's specific advantage here: the solver can predict how long a
candidate route takes *this athlete* at the prescribed effort. A
time-prescribed session ("3 h easy, 900 m descent") can therefore be matched
on predicted duration, not just distance, which no generic route planner
does.

Three tiers, cheapest first:
1. **From the athlete's own history (no routing).** Every past run is
   already a route with known distance, climb, descent and surface. Rank
   past routes (and simple combinations: out-and-backs, two loops from home)
   by fit to the workout: predicted duration at the prescribed effort,
   descent, climb, max descent per session (the spike guard), surface, and
   start point. This is the MVP and uses only data Grade Runner already has.
2. **Repeats on a known segment.** For descent targets, find descents in the
   athlete's heatmap with a suitable steady grade and length (e.g. 100–300 m
   drop) and prescribe *N* repeats plus the approach. Hill repeats meet a
   descent target in the least time, so they fit the time cap best.
3. **New loops from nearby trails.** Generate candidate loops from OSM
   trails near a chosen start, then score them like tier 1, with a bonus for
   segments the athlete has run before (heatmap familiarity). Two
   implementation options:
   - *Use a routing service's round-trip feature* (GraphHopper and
     openrouteservice both offer round trips for a target length; vary the
     seed to get many candidates, then score them). Fastest to build;
     depends on the service's terms, quotas and foot/hiking profiles
     (check before relying on them).
   - *Own graph search* on an OSM trail graph (Overpass) with DEM elevation.
     Full control over descent targets and familiarity, but much more work.
     Do this only if the service's candidates fit descent targets badly.

Data:
- **Heatmap** from the athlete's own activities. Strava's personal heatmap is
  not available through the API, but each activity's summary polyline comes
  with the activity list (the backfill already pages through it), so a
  heatmap of all runs costs no extra requests. Full-resolution streams are
  only needed for the routes actually suggested. Shown only to the athlete
  it belongs to (Strava terms).
- **Trails**: OSM via Overpass (paths, tracks, `sac_scale`, surface).
  Surface classification already goes through Valhalla (`api/surface.ts`).
- **Elevation for new routes**: a DEM. For Norway, Kartverket's open
  national terrain model; elsewhere a public DEM service. For segments the
  athlete has run, their own recorded elevation can be compared against it.

Constraints from the plan apply to suggestions: the spike guards (distance,
time and descent vs the previous 30 days), the time budget (predicted
duration within the slot), and the availability slot's start point (home,
work).

### Build order

1. Load ledger (layer 1). **Built (2026-10-20):** `src/plan/loadLedger.ts`
   (+ tests). Validated privately against an existing app's weekly scores
   for the same training; that script and its detailed results are kept
   outside this repo. Summary, at the athlete's VO2max and an earlier, lower
   LT2 setting, on 20 complete
   weeks: weekly mechanical error 2.9% as is (1.0% after one scale factor),
   against 5.2% for km × constant and 5.3% for hours × constant. The
   42-day chronic level stays within about 1 point of the app's over 126
   days, through SMVE. The metabolic channel (TSS-style, HR-free) adds
   little beyond duration at the weekly level (r 0.99 with plain hours).
   Per run it tracks Strava Relative Effort at r 0.95 (n = 88).
   - *Summary fallback* (no points), fitted on 328 cached runs: mechanical
     about 4% error vs the points-based ledger, metabolic about 14%, descent
     about 10% (in-sample, on the runs it was fitted to).
   - Coverage (2026-10-21): 30 runs from 13 Aug to 20 Oct 2026, including
     Oslo Trail Challenge, were added through the Strava MCP
     (`scripts/importStravaMcpStreams.ts`). The app's own `/api/strava`
     route was not used, so no app API quota was spent. Two are treadmill
     runs and have summaries only. The 20 Oct run is also summary-only: its
     streams came back inline and couldn't be copied verbatim. Points are
     missing for about half of Feb–Mar 2026 and late 2025. Non-running
     activities are not cached (the backfill keeps runs only); for this
     athlete those are strength sessions plus one kayak trip.
   - *Race cap* (`capSpikes`): each day limited to 1.3× the biggest capped
     day of the previous 30 days (or half the biggest of the previous 90,
     after a break). An earlier version referenced 7× the chronic level and
     still let SMVE lift the chronic level from 63 to about 82; this one
     holds it to 63.3 → 67.0 (+6%), against 64.0 → 93.1 raw. Since 2025 it
     trims 10 days: the races, plus long runs more than 1.3× the previous
     month's biggest day (by 3–27%, e.g. the 19 Apr 2026 race simulation,
     284 → 207). Those runs were above the spike guard anyway, so not counting
     their excess when prescribing is intended. The cap compares against
     nothing in the first month of a history, so run it over the whole
     history.
2. Per-run fitness index (layer 2) and durability index (see "Muscular
   durability"), with their validation. *Go/no-go gate* for the adaptive
   part.
   **Fitness index: built, promising but not validated (2026-10-21).**
   `src/plan/fitnessIndex.ts` (+ tests), checked by
   `scripts/diagFitnessIndex.ts --flatMaxGrade=0.08 --minSampleMin=8`.
   Method, as frozen: power at a reference HR (the median run's mean
   HR). The HR-power slope is pooled from within-run variation.
   Each run contributes only its level, from samples whose last 2 min
   stayed within ±8% grade, with at least 8 min of them. Runs whose mean
   HR is more than 15 bpm from the reference are dropped, and so are the 3
   runs whose elevation data is bad (points-based mechanical load more
   than 1.5× the summary estimate; they slightly inflate stage 1's numbers
   too). Results, scored on 2026 runs only:
   - *Noise*: pace-derived power 3.1% per run (pairs ≤ 3 days apart),
     about 2.5% between two 28-day block means. Measured (device) power
     2.7% and 2.2%. Without the terrain filter, all 256 runs with HR give
     11% per run, because hilly runs read lower (rank correlation −0.75).
   - *Coverage*: 117 of 256 runs qualify. Most 28-day blocks have only 2–7,
     and the block figure comes from the 5 blocks with ≥ 4.
   - *Remaining bias*: longer runs still read lower (rank correlation
     about −0.5 with duration). A covariate correction (climb/km, log
     duration, HR offset) fitted on 2020–2025 made 2026 noise worse
     (4.9% → 8%), so it was dropped.
   - *Slope*: power-on-HR gives 0.124 W/kg per bpm, HR-on-power inverted
     0.296. Errors in both variables put the truth between them, and the
     slope across the athlete's lab step test sits inside
     (`--slopeMode=lab`). The pooled fit is attenuated, so the method
     isn't yet general for athletes without a lab test.
   - *Absolute check against the lab test (one point, rough):* the lab
     stage nearest the reference HR, converted to flat Minetti power, is
     within 0–3% of the index in the two months around the test (the
     index reads at or slightly above a flat treadmill, slightly below a
     1% incline). One point, so a sanity check, not a calibration.
   - *Validity, inconclusive, and corrected (2026-10-21)*: the first
     version of this check read the covariate-adjusted index, which the
     method had dropped; on the frozen (raw) index: Oslo Trail Challenge
     2020 → 2024 → 2026 got 9% then 13% faster, but the index over the 6
     weeks before moved only +0.9% then −0.7%, so it missed the biggest
     improvement in the data. Askerspurten 2025 → 2026 (1% slower, index
     −0.7%) and Saksumdal 2024 → 2025 (2% faster, index +5%, but n = 2
     runs before 2024) point the right way, at differences near the
     index's resolution. A check against
     hard-effort VO2max estimates (n = 7) showed no relationship, but that
     check is circular (same pace model, assumed VO2max).
   - Verdict so far: quiet enough at block level (2–3% against 4–10%
     effects) *where blocks have enough flat running*. Not yet shown to
     track fitness. Next: the durability index, then a longer validity
     check as more races accumulate.
   **Durability index: pass bar, fixed before looking at results
   (2026-10-21).** `src/plan/durabilityIndex.ts`, checked by
   `scripts/diagDurabilityIndex.ts`. Per run ≥ 90 min moving: skip the
   first 15 min, then compare the early third of the remaining moving time
   with the late third. *Descent fade* = log(late/early) speed within three
   grade bands (−5…−10%, −10…−17%, < −17%), each needing ≥ 3 min in both
   thirds, with grade as a covariate inside the band, combined by
   information weight. *Flat fade* is the same for grade-adjusted speed,
   −5…+8%, running gait only. Method choices are made on runs up to 2025,
   then scored on 2026. To pass:
   - *Dose-response:* descent fade grows with duration (rank correlation
     ≤ −0.3 on runs up to 2025) and holds after subtracting flat fade.
     A 90 min run losing as much as a 5 h run would mean pacing, not legs.
   - *Placebo:* the first third against the middle third should read much
     less than early against late. Its spread across runs is the noise
     floor; a block bootstrap within each run gives each run's own SE.
   - *Resolution:* the effect to resolve is a 5-point change in
     duration-adjusted late-descent loss across a build (e.g. 12% → 7%),
     an assumption, since no study gives a training effect size. Pass if a
     12-week mean of 2026 runs has SE ≤ 2 points. With only about one long
     run a week, a 28-day block isn't expected to pass.
   **Result (v1, 2026-10-21): fails.** 46 runs have descent in both
   thirds (29 up to 2025, 17 in 2026). Grade matching worked: in the two
   shallower bands, early and late mean grades differ by ≤ 1 point; in the
   steepest by up to 5 (Soria Moria −26% vs −21%), which the in-band grade
   covariate absorbs. Terrain within a band did not:
   - *Noise:* duration-adjusted fade spreads 14–17 points per run, and
     the median per-run bootstrap SE is 8–12. A 12-week block of about 5
     runs gives an SE of about 5–9 points, against the 2-point bar.
   - *Route effect:* on many 2 h trail runs, the late descents are *faster*
     (+20 to +48%). The fade rises with descent per km (rank correlation
     +0.55 up to 2025), consistent with technical trail early and an easy
     road or gravel descent home late. Grade bands can't see surface.
   - *Dose-response:* weak. Rank correlation with duration −0.32 (the bar
     is −0.3), but −0.20 after subtracting flat fade, and none with early
     descent. Only the ultras show clear loss: Soria Moria −28% (24 h),
     Ecotrail −21%; but the backyard ultra (a 2.5 km loop, so the terrain
     is identical) shows only −5%.
   - The interleaved placebo (alternate 10 min blocks) spreads 7–10
     points, so even with the same mix of fresh and tired legs, per-run
     terrain sampling alone is about the size of the effect to resolve.
   Kept as code: the module and diagnostic document what was tried.
   *Is there anything to find?* A first per-lap look at the 2020 hourly
   2.5 km loop and the 2025 backyard ultra seemed to show descents 6–16%
   slower within 1–3 h, with flat speed unchanged. That was a composition
   artifact: which segments counted as descent varied from lap to lap (4.5
   to 9.2 min per lap). See the v2 result for the matched version.

   **Durability index v2: terrain matched across runs. Pass bar fixed
   before fitting (2026-10-21).** Descent passages: every visit to a ~55 m
   map tile in one direction (8 headings) at grade < −5%, from all runs
   with points (short runs give the fresh speed on the same descents). A
   tile counts if it recurs in ≥ 3 runs. Visits less than 10 min after a
   previous visit to the same tile in the same run, and the first 10 min of
   each run (warm-up), are dropped. Fit: log speed = tile effect + run
   effect + β × hours into the run (moving time, up to 5 h; races beyond
   that contribute their first 5 h, so ultras don't set the slope). The
   run effect absorbs the day's fitness and choice of effort, and the tile
   effect the terrain, so β only comes from the same descent being run at
   different times into different runs. The same fit on flat tiles (|grade|
   < 3%, running gait) gives a flat β. SE from a bootstrap over runs.
   Not a clean holdout: v1's 2026 numbers were seen first. To pass:
   - *Signal:* the pooled descent β is negative, and descent β minus flat β
     is negative with a 95% interval excluding zero.
   - *Resolution:* the same 5-point bar as v1, on loss at 2 h (2β): a
     12-week block's β needs SE ≤ 1% per hour.
   **Result (v2, 2026-10-21): fails both bars.**
   `scripts/diagDurabilityTiles.ts`: 343 runs, 21,244 descent and 36,912
   flat passages.
   - *Signal:* pooled descent β −0.9%/h ± 1.5 (dose ≤ 5 h), flat
     −1.4%/h ± 1.0, difference +0.5%/h (95% −3.0 to +4.1). With dose
     ≤ 3 h, descent +0.3 ± 1.8; with no cap, −1.0 ± 1.4. The same descent
     run late in a training run is not measurably slower than run fresh.
   - *Positive control:* on tiles matched lap to lap, the backyard ultra's
     descents read +6% on lap 1, stay within about ±5% through lap 8, and
     reach −8 to −10% by laps 13–16. A slow fade, mostly beyond the 5 h
     dose cap, so it is consistent with the training-run null rather than
     a sign the estimator misses it. Its fitted slope within 5 h is
     +0.2%/h.
   - *Matching is lossy:* on the 2.5 km loop run 17 times, only 3 of 82
     descent tiles were hit ≥ 5 times (tile edges, heading sectors and the
     −5% grade cut all cut repeats with GPS jitter). That costs precision,
     not bias; even 3× the matches would leave block SEs far above 1%/h.
   - *Convergence:* 50, 500 and 2000 rounds of alternating demeaning agree
     to 0.01%/h.
   - *Resolution:* 12-week block SEs are 3–20%/h, against the 1%/h bar.
     By year: 2025 −3.0 ± 2.4, 2026 +1.4 ± 2.0.

   **Gate decision (2026-10-21): durability index no-go at block level.**
   Neither version can track durability across a build from this
   history. What remains usable:
   - Per long race or lap event, descriptively: the late-descent loss on a
     course where terrain is identical or repeated (laps, the same race
     in different years). Season scale at best, and only when such events
     exist.
   - Design point 4's "durability stalls → shift to descent and strength"
     branch can't be driven by a measured index. It falls back to design
     point 1: descent metres and steep descent progress as exposure
     targets on their own, with no feedback from a durability reading.
     Stage 3 doesn't wait on this.
   - Worth retrying only with data the history lacks: repeated, recorded
     long efforts on one course (e.g. a monthly loop test), which is a
     protocol to ask the athlete for, not something to mine.
3. Response model and backtest (layer 3).
   **Design and pass bar, fixed before fitting (2026-10-21).**
   `src/plan/responseModel.ts`, checked by `scripts/backtestResponseModel.ts`
   (data via `scripts/planRunData.ts`, which reuses stage 2's frozen
   index). Blocks of 42 days with ≥ 3 index readings; a pair is two
   adjacent blocks. Outcome: change in mean log index between them.
   Predictor (the ramp): change in log mean chronic load between them.
   Responsiveness is the elasticity (index % per load %), one per athlete.
   - *Counted first:* 14 usable pairs (58 blocks, 2020 and 2024–2026);
     9 with ≥ 4 readings. Ramp SD 0.26 (log), so at 3.5% noise per pair
     the smallest detectable elasticity is about 0.10. Thin: 13
     walk-forward predictions in all.
   - *Ramp in hours, not mechanical load.* Mechanical load counts
     distance, and a fitter athlete covers more distance in the same
     hours, so a mechanical ramp partly *is* the fitness change. Primary
     ramp: chronic moving hours (race-capped like the ledger). Mechanical
     load is reported alongside.
   - *Confounds reported, not fitted:* change in the readings' mean
     duration (the index reads lower on long runs) and season (month).
   - *Models, walk-forward* (each pair predicted only from pairs whose
     later block ends before its later block starts): M0 no change; M1 a
     fixed prior elasticity; M2 per-athlete elasticity, Gaussian prior ×
     time-decayed (75-day half-life) weighted likelihood, pair variance
     4.9%² × (1/n₁ + 1/n₂) (per-run spread from stage 2). No
     lagged-index term: a noisy previous block mean would give a spurious
     mean-reversion win.
   - *Prior (own assumption, no published value in these units):*
     elasticity 0.1 ± 0.1, i.e. 10% more chronic load → about 1% more
     index.
   - *Pass:* M2's walk-forward RMSE below both M0 and M1, the improvement
     over M0 with a 95% bootstrap interval (over predicted pairs) above
     zero, on the hours ramp. If it fails, stage 4 uses the fixed prior
     ramp, which was the first step in the build order anyway.
   **Result (2026-10-21): fails the bar; a dose-response is there, but a
   per-athlete fit adds nothing over the prior yet.** 14 pairs, 117
   readings.
   - The index change tracks the hours ramp (r 0.70; mechanical 0.69, the
     two ramps correlate 0.99 here, so the distance coupling didn't
     matter on this history). The readings' duration mix barely moves
     with the ramp (r 0.13).
   - Walk-forward RMSE over 14 pairs: no change 7.95%, fixed prior 6.45%,
     fitted 6.39% (mechanical ramp: 6.41% and 6.51%). The fitted model
     beats no change by 1.6 points, 95% bootstrap −0.8 to +3.5, and is
     closer than no change on 9 of 14 pairs. Fitted and prior are tied.
   - Elasticity: 0.23 ± 0.03 over the whole history without time decay,
     0.09 ± 0.06 with the 75-day half-life. The drop comes mostly from two
     2026 pairs around Soria Moria: the 24 h race is one of three readings
     in its block, and the index reads lower on long runs, so that block
     reads low and the next one looks like a rise (−38% hours → +4%). The
     ± is too narrow: residual errors (about 6%) are larger than the
     assumed pair noise.
   - *Sensitivity (after the fact, so it can't change the verdict):*
     dropping readings from runs over 5 h (which removes those two pairs;
     11 left) gives r 0.87, RMSE no change 9.7%, prior 7.8%, fitted 7.3%,
     fitted beating no change by 2.4 points (95% 0.4 to 3.9): that would
     have passed. Also dropping the 2020 pair (its ramp is partly the
     chronic EWMA warming up from zero at the start of the Strava history;
     10 pairs left): 95% −0.2 to 4.2, just short. Elasticity in these
     variants: 0.14 decayed, 0.25–0.30 undecayed. The pre-registered set
     included ultras; a future re-run should exclude readings over 5 h
     from the start, which is now fixed as the next version's rule.
   - *Season confound, not separable here:* the big positive ramps are all
     spring builds (Feb–May), when the index also rises after winter. Any
     season effect is inside the 0.23.
   - *Decision:* stage 4 starts with the fixed prior ramp (elasticity 0.1
     for predicting what a build does to the index). The response model
     stays as a monitor: re-run this backtest as pairs accumulate (about
     5–6 a year at the current recording rate, since many blocks have
     fewer than 3 readings) and switch to the fitted value
     only once it passes. A wider prior (0.1–0.25) is supported by the
     whole-history fit, but the prior's centre was fixed before looking,
     so it stays.
4. Plan generator with the time budget as a hard constraint, fixed (prior)
   ramp first, then the fitted ramp
   (layer 4), plus UI: race selection, weekly plan, planned vs actual.
   **Generator built, fixed ramp (2026-10-21); UI not yet.**
   `src/plan/planGenerator.ts` and `src/plan/sessionGuard.ts` (+ tests),
   run on the real history by `scripts/planFromHistory.ts` (goal race and
   availability from `athlete.local.json`'s optional `plan` section,
   otherwise a labelled example). A pure function of history, weekly
   availability and the goal race, so re-planning is a re-run.
   - *Load:* each week's target comes from the chronic level the ledger
     reaches with everything planned so far (same `capSpikes` + `ewma`),
     +5% chronic per build week (an assumption, about 5% more weekly volume
     per week). Every 4th build week is a deload at 70%. Recovery weeks
     after a recent race by its duration (< 1.5 h none, < 4 h one easy
     week, < 10 h one easy + one maintenance, longer two easy + one
     maintenance: an assumption to check). Taper: two weeks at 70% and
     50% for races ≥ 3 h, one at 60% otherwise. Bosquet et al. 2007's
     meta-analysis found 8–14 days with a 41–60% volume cut, intensity
     and frequency kept, best; the split is this design's.
   - *Hours are a hard cap:* every session fits its slot. On this
     athlete's points runs, load per hour tracks speed (rank correlation
     0.73), not terrain (−0.19, since hills slow you down), so the only
     density lever is intensity. One quality session per build week (at the
     90th-percentile load per hour), never the day after the long run;
     what that can't cover shows as "budget binds" rather than more
     intensity. This revises design consequence 1 of "Time budget": climb
     and descent add eccentric load (tracked separately), not mechanical
     load per hour.
   - *Session guard, per run:* duration, distance, descent and steep
     descent each within 1.1× the biggest *non-race* run of the previous
     30 days (half the 90-day biggest after a break), including runs
     planned in earlier weeks, evaluated on the session's own day. A race is a run more than 2× its reference
     on duration or distance. Floors any athlete can take (guesses): 45
     min, 8 km, 300 m descent, 150 m steep descent. On the real history it
     flags the 19 Oct 2025 run (distance 1.53×, time 1.15×) and the 13 Oct
     steep-trail run on all four, and keeps Oslo Trail Challenge (26 Sep 2026)
     out of today's reference (long run 73 min).
   - *Schedule input* (user design, 2026-10-21): a weekly running volume,
     a preferred long-run day that any given week can move, and a maximum
     long run (`suggestLongRunMaxMinutes` proposes about 35% of the race's
     expected duration, 2–5 h, at most 75% of the week: an assumption).
     The other runs are spread around the long run (for a Saturday long
     run: Tue and Thu, plus Sunday at 4 runs a week), each at most 75 min,
     the week's remaining minutes split evenly. Strength days and the
     quality day respect the neighbouring weeks' long runs too.
   - *Carbs on long runs* (user request, 2026-10-21): every run of 90
     min or more gets a carb target that steps up 5 g/h per run from the
     athlete's demonstrated intake (30 g/h without a log) to the race's
     planned intake (the fuelling setting), then holds; a warning if the
     race intake isn't practised at least 4 weeks before race day.
     Gut-training studies (e.g. Costa et al. 2017) support practising
     race-level intake; the step and start are this design's assumptions.
     Example: 30 → 60 g/h by early January.
   - *Long-run weeks* (user idea, 2026-10-21): every other build week
     (`longRunWeekEvery`, default 2) the long run may go past its usual
     slot up to `longRunWeekMinutes`, and the week's other runs shrink so
     the week still fits the budget. The guard still holds it to 1.1× the
     biggest run of the previous 30 days, so it grows from one long-run
     week to the next. Not in deload, taper or recovery weeks. Example
     (5 h/week, 240 min allowed on long-run weeks): the long run grows 150 →
     163 → 179 → 196 → 215 → 236 → 240 min by late March, alternating
     with 150 min weeks; projected chronic level 44 (vs 45 without), and
     the "long run under 40% of the race" warning goes away. Whether
     alternating beats a steady weekly long run isn't known from the
     literature read so far; it's the budget that forces the choice.
   - *Strength* (user decision, 2026-10-21): outside the hour budget but
     always in the plan. Two 25 min sessions every week except race week,
     never on the long-run day or the day before it, spread through the
     week and preferably after an easy or quality run.
   - *Descent:* weekly descent and steep descent each grow at most 10% a
     week; in the specific phase (the last 6 weeks before the taper) one
     run a week is a descent session.
   - *Feasibility (descriptive until stage 5):* projected chronic level on
     race day against the level before past races of 0.5–2× the goal's
     duration, the first week the budget binds, and a warning when the
     longest planned run is under 40% of the race's expected duration.
   - *Example on the real history* (5 h/week, a 6.5 h race on 29 May
     2027): 3.5 h in the first week, the budget binds from December (fully
     from mid-January), long run 72 → 150 min (the weekend slot), projected
     chronic level 45 against 38–40 before Ecotrail and this year's Oslo
     Trail Challenge, and no guard breach in 115 planned runs. The long run
     stays at 2.5 h, so it warns (see long-run weeks below). The comparable-race list also includes
     about ten pre-2024 runs flagged as races by size alone (summary-only
     years); the comparison uses the best of them, so they don't change it.
   - *UI note:* a session shown in minutes alone repeats the 19 Oct 2025
     failure (within time, 1.53× on distance). Show sessions near their
     allowance as "150 min or 23 km, whichever comes first".
   - *Not built yet:* the UI (race selection, weekly plan), stored plans
     and planned-vs-actual with the "below plan for two weeks" message
     (weakness 5), budget borrowing between weeks, converting sessions to
     routes on the athlete's terrain, and the Strava race flag.
5. Course-specific readiness (layer 5a).
6. Route suggestions: tier 1 (own history) first, then descent repeats
   (tier 2), then new loops (tier 3).
7. Daily health record and recovery modifier (layer 5b); choose the data
   source then. **Deferred** until stages 1–6 work (user priority,
   2026-10-20).
8. Multi-athlete infrastructure: server-side storage, Strava webhooks,
   per-athlete fitting jobs. Resolve the Strava terms question before this.

### User input: automatic first, a few quick asks (user direction, 2026-10-21)

The app should run itself from Strava as far as possible, and ask only
for what it can't get:
- **Sleep and morning HRV**, entered by hand until a Garmin health
  connection exists (stage 7). One optional, skippable check-in a day.
  Stored from now on, so the recovery modifier (layer 5b) has a history to
  start from when it's built; until then it doesn't change the plan.
- **Carbs taken on each long run** (g/h or total grams, plus optional GI
  trouble 0–3), logged after the run syncs. This closes the loop on the
  carb targets above: the demonstrated intake sets where the next targets
  start, and the race prediction can run at the intake the athlete has
  actually trained (the solver already takes intake g/h as an input), so
  the goal race screen can show what under-trained fuelling costs in
  finish time.

### Climb, descent and treadmill grades (built 2026-10-27)

User request: track climbing as well as descent, adjust the rest of the
week when a run goes well past its planned descent, and let treadmill runs
carry a grade per lap.

- **Climb** is a guard quantity like descent (sessionGuard.ts): each run
  within 110% of the biggest of the last 30 days (floor 300 m), each week at
  most 10% over the last. Points runs measure it; summary runs use Strava's
  own elevation gain, which is better than the summary's descent estimate.
  A planned run climbs what it descends (a route returns to its start), so
  both limits bound one number.
- **The week so far counts.** The first plan week grows from what was
  actually run the week before (not from twice the biggest recent run),
  and descent, steep descent and climb already run this week come off the
  week's limits. A run that goes more than max(100 m, 25%) past its day's
  planned descent or climb re-plans the rest of the week (needsReplan),
  the morning after: the generator reads runs before today only.
- **Going over doesn't raise the limits.** A run's descent, steep descent
  and climb count toward later per-run references only up to its own
  allowance (runReferences' credited runs); duration and distance count in
  full. Next week grows from this week's total or its limit, whichever is
  less; the first plan week from the week before, capped by one level of
  the same rule.
- **Weighted hikes plan climb first**: up to HIKE_CLIMB_PER_HOUR (500 m/h,
  an assumption) within the run's climb allowance, with 40% of the week's
  climb and descent set aside for it so the descent session and long run
  keep theirs; descent only as far as its limits (the rest on a treadmill
  or walked down). The session says how much to climb in total, then stop.
  Strava "Hike" activities' gain (by activity id; no descent on a trainer)
  counts toward the weekly climb and descent, the climb reference and the
  overshoot re-plan, but not toward time or load.
- **Treadmill grades.** Lap the watch at each grade change; the Runs tab
  lists indoor runs of the last 90 days (Strava's trainer flag, no GPS
  stream, or no gain) and fetches a run's laps on request (one call,
  api/strava/laps.ts) to enter a grade per lap. Climb and descent are
  d g / sqrt(1 + g^2) per lap of belt distance d; the load is runningImpact
  on one segment per lap. Laps without a grade count as flat. The same editor
  opens from a done indoor run on Today and Schedule (DoneRunLine), and
  loads the laps as it opens.

### Progress page (built 2026-10-28)

`#/<tab>/progress` (`ui/plan/ProgressView.tsx`, routed in `App.tsx` over
the tab that opened it, so that tab stays lit and Back returns there).
Opened from a line on Today (with a 3-month sparkline of the 6-week load),
a button on the week view and a button under the finish time on the goal
race card. No sixth tab: five already fill a phone's width. Order after a
UX review (2026-10-29): range chips, training load, race-day training (the
readiness bar from All weeks, `ReadinessCard.tsx`), per week, predicted
finish (one line until it has changed once), fitness last as experimental.

Copy is shared in `ui/plan/progressCopy.ts`. The load trend is read against
this week's phase: a drop in a recovery, easy or taper week reads "as
planned", a drop in a build week isn't a headline, a rise is shown. The
finish label is the goal race card's ("Best-case" until the pacing margin is
fitted). The load chart shades weeks by phase (past weeks from
`storage/phaseLog.ts`, which records each week's phase once it starts; ahead
from the plan) and draws the plan ahead as a dashed line
(`progressSeries.ts`'s `planProjection`: the plan's capped levels, moved to
start at today's shown level). The cards:

- *Predicted finish over time.* `GoalRaceSettings.predictedFinishS` is
  overwritten on every re-solve, so `storage/predictionLog.ts` keeps a
  copy: one entry per change, keyed by course and race date, one entry per
  day at most. `usePlan` writes it whenever the cached prediction changes.
  It starts on the day it was built; rebuilding past predictions would mean
  refitting the model as of each past date, so there is no backfill. Drawn
  as a step line held to today. The copy says it also moves when a
  setting changes, not only with fitness.
- *Training load.* `plan/progressSeries.ts`'s `loadSeries`: runningImpact's
  mechanical score, the generator's 42-day and 7-day EWMAs, shown per week
  (7 x the daily level). The raw series, not `capSpikes`, so a race shows as
  the jump it was. The EWMAs start at the first run, so a short window has
  no warm-up ramp. Labelled "6-week average" and "Last 7 days"; no
  fitness/fatigue names, since a load average isn't a fitness measurement.
  The per-run fitness index stays off the page until it's validated (§15
  stage 2).
- *Per week / per month.* Hours, km, climb and descent; months when the
  range is over about 13 months. Strava hikes add climb and descent only.
- *Fitness, experimental (added 2026-10-28).* The frozen stage 2 index
  (§15 stage 2 above), shown as flat-ground pace at the reference HR: each
  run a dot, the line a trailing 42-day mean where at least 3 runs fall in
  the window. `plan/fitnessFromRuns.ts` runs the same steps as
  `scripts/planRunData.ts` on the stored runs and caches a compact summary
  per run (`fitnessIndex.ts`'s `CompactRunSummary`: means plus the
  within-run sums the pooled slope needs, so no samples are stored). Only
  runs with full data can give a reading. Checked against the script on the
  Strava cache: 117 readings, per-run noise 3.2% on 2026 (3.1% above). The
  card says it isn't shown to follow race fitness, which is still the open
  question above.

### Installable app (PWA, built 2026-10-29)

- vite-plugin-pwa (generateSW). The manifest has `id`/`start_url`/`scope` `/`, is
  standalone, and uses `--bg` as its background and theme colour. Icons: the rail's
  Mountains glyph on `--brand`, a separate maskable 512 with the glyph inside the
  safe zone, and an apple-touch-icon. There are shortcuts to Today, Schedule and
  Progress.
- Precache: the app shell. All data is in localStorage, so the app opens offline.
  Runtime caches: Google Fonts, and the last 60 OSM tiles (they are opaque, so each
  costs several MB of quota). `/api/` is never cached, and navigations to it skip
  the app-shell fallback, because the Strava OAuth callback is a navigation that
  has to reach the server.
- Updates use prompt mode: "A new version is ready · Reload / Later"
  (`src/pwa/UpdatePrompt.tsx`, mounted from main.tsx outside App so tests never
  import the virtual module). It checks on becoming visible and hourly, because
  hash routing never navigates.
- `navigator.storage.persist()` runs on start.
- "Install app" in Settings uses `beforeinstallprompt`, which is caught at module
  load in `src/pwa/installPrompt.ts`. The row is hidden where the browser doesn't
  offer it or the app is installed.
- Offline, the Strava session check reads as offline, not disconnected. It
  re-checks on `online`, and the sync and settings pull follow.

### Uphill intervals (built 2026-11-01)

- **What changed.** Every build week's threshold run is now uphill intervals: N × M min at
  threshold HR, jogging back down. `thresholdReps` gives about 40% of the run as work,
  10–30 min in all. Reps last 3 min more than 24 weeks out, 4 min more than 16 out,
  5 min more than 10 out, and 6 min after that. A rep is at most half the work, so
  there are always at least 2 reps.
- **Hills.** The intervals draw on the week's descent and climb limits at the descent
  session's rate (perHour 1). They rank after the descent session and the long run and
  before the hike and the easy runs, so the long run keeps its hills.
- **Climb is a ceiling, not a target.** The week's limit often leaves only 70–150 m. The
  card says to climb about that much and do the remaining reps flat at the same HR, and
  that all flat is fine.
- **When it falls back.** Under 50 m of climb, which happens in most specific-phase weeks
  because the downhill run takes the hills, the card shows "Threshold run" with flat
  reps (`sessionTitle`).
- **Doing them flat.** Matching is by minutes only, so flat reps count as done. Less
  descent than planned doesn't trigger a re-plan (only an overshoot does). Next week's
  cap grows from what was actually run, floored by the single-run allowance.
- Plan inputs key bumped to 13.

### Hill sprints in base (built 2026-11-27)

- **What (user request).** One easy run a week in base ends with hill sprints: 8-10 s
  close to all-out up a steep hill, walking back down 2-3 min between. Power and running
  form with little fatigue. None in specific, deload, taper or recovery weeks.
- **Dose (`hillSprintCount`).** Assumption, a common progression rather than a measured
  dose: 4 at first, one more every two weeks since the plan began
  (`PlanOptions.weeksSinceStart`, from `strengthStartedOn`, or from 23 Nov 2026 for a plan
  begun before sprints were added, so they start at 4), up to 8.
- **Which run.** An easy run of 30 min or more, preferably not the day before the long
  run or next to the uphill intervals. The run's time, load and hills don't change.
- Shown as "Easy run + hill sprints", with the count on the card. Inputs key 22.

### B races (built 2026-12-14)

- **What (user request).** Besides the goal (A) race, any number of B races: races that
  matter but aren't the goal. Each has a name, date and expected time (distance
  optional); no course or prediction needed. Set on the race tab under the goal race.
- **Taper and recovery by length, like an A race (`bRaceWeeks`).** The weeks before a B
  race follow `taperFractions` of its expected time (3 h or more: two weeks at 70% then
  50% of the last full week; shorter: the race week at 60%). After it: `restDaysAfter`
  days off, then `recoveryWeeks` easy and maintenance weeks. The B race replaces that
  week's long run; there is no running the day before it or after it that week. Deloads
  count again from the build after it.
- **Goal race unchanged.** The long runs' effort and hills, the strength blocks, threshold
  rep lengths and the specific phase all still count down to the goal race. Weeks before a
  B race's taper are the same as without it.
- **Load.** The race's load (expected hours at the steady-block density, an assumption)
  counts toward the chronic level after it, capped like any spike in the ledger. It never
  counts toward the session guard: days marked as races (B races, confirmed races, goal
  races) are races in `runReferences` whatever their size, so a 50k doesn't raise the
  long-run limit. A past B race not yet synced still gets its days off and recovery.
  Past B races stay listed for four weeks, so one not run can be removed and its days
  off go with it.
- **When it doesn't fit (`RaceConflict`), warned on the race tab and the plan overview.**
  The goal race's taper always wins; a later B race's taper wins over an earlier one's
  recovery.
  - in the goal race's taper: not planned ("run it easy, or skip it");
  - on or after the goal race: not planned;
  - its recovery runs into the goal race's taper: planned, cut short, warned;
  - fewer than `MIN_BUILD_WEEKS_AFTER_B` (4, an assumption: one build block) build weeks
    between its recovery and the goal race's taper: warned;
  - its taper starts before the B race before it has been recovered from: warned.
- Inputs key 24.

### Moving the build sessions, and flat intervals (built 2026-11-30)

- **What (user request).** The intervals, the downhill run, the weighted hike and the
  hill sprints can each be moved to a day of the athlete's own ("Move to another day" in
  the session sheet, for sessions today or later). The intervals can be set uphill or
  flat (a track in winter). Both hold from that week on, until changed: unlike a
  long-run move, which is one week's. "Let the plan pick" goes back to automatic.
- **Storage.** `PlanSettings.sessionMoves` (kind -> Monday -> weekday or null) and
  `flatIntervals` (Monday -> flat); a week takes the latest entry at or before its Monday
  (`stickyAt`). Setting one drops the entries of later weeks.
- **Run days (`pinRunDays`).** A pinned weekday that isn't a run day takes the place of
  the nearest unpinned run day (the later on a tie), in every week including the current
  one, so a re-plan after the pinned day doesn't bring the replaced day back. Pinned days
  go first in the slot order, so a light week, which drops trailing days, keeps them. A
  pin on the long-run day (including a long run moved there that week) is ignored.
- **Placing.** A pinned session goes on its day even if that's the day after the long run
  or next to strength: the athlete's call. The automatic picks keep off the other pinned
  days where they can. Done kinds this week are still not planned again.
- **Flat intervals.** Same reps and load, no climb, descent or steep descent; the week's
  hills go to the other runs. Shown as "Flat intervals". Inputs key 23.
- A pin for a session the week doesn't have (sprints outside base, a hike outside the ME
  block) still makes its day a run day: the athlete picked that day.

### Done against plan, and building too fast (built 2026-11-07)

- **Why (user request).** See per week how much was done against what was planned, for
  km and climb, and whether the athlete is building too fast.
- **Planned (`plannedTotals`, progressSeries.ts).** From `weeksWithLog`, so past weeks
  come from the plan log (from 2 Nov 2026 on) and the rest from the plan. Counted like
  `weeklyTotals`: runs' time, distance and hills; a hike's hills only; no strength.
  A race week is marked and not flagged.
- **Flags (`weekFlag`).** "Too fast": the week (so far) more than `RAMP_STEP` (1.1,
  the plan's own weekly hill step and the session guard's 10%) over the biggest of the
  `RAMP_WEEKS` (4) weeks before. The biggest, not the average, so a normal week after a
  lighter one isn't flagged. Plus a floor (5 km, 0.5 h, `OVERSHOOT_M` for hills). "Over
  plan": past the planned amount by the overshoot margin (`OVERSHOOT_SHARE`).
- **Chart.** Progress's per-week bars: done filled (red too fast, amber over plan),
  planned as a dashed outline behind, and the plan's next 4 weeks. The current week
  shows a line of advice once it crosses. Per-month view: done only.
- A hike ticked by hand with no Strava activity adds no climb to done.

### Past weeks as planned (built 2026-11-02)

- **Why.** The plan holds only the current week and those ahead, and every re-plan
  (Mondays, a changed setting, an update that bumps the inputs key) dropped the days
  before it, so the schedule couldn't go back to last week.
- **Log (`plan/planLog.ts`, `grade-runner.planLog.v1`).** Before a plan is replaced
  (`replacePlanSnapshot` in usePlan, also on Reset plan), and whenever days pass, each
  day before today that the plan covered (from the day it was made) is kept with its
  sessions (empty = a planned rest day), and each such week's header without sessions.
  The last plan for a day wins; a mid-week plan doesn't overwrite the days before it.
  Kept 400 days.
- **Schedule.** `weeksWithLog`: logged weeks before the plan's, and the current week's
  days before a mid-week re-plan from the log. Past weeks read "Last week" / "N weeks
  ago", with what was run against what was planned; strength and hike ticks work on
  them too (`useSessionDone` takes weeks).
- **Mid-week re-plans keep the week's one-offs (2026-11-04).** Uphill intervals well
  past their planned climb trigger a re-plan (overshotSincePlanned), which didn't know
  they were the week's quality session and planned another two days later. Now
  `kindsDoneThisWeek` reads this week's past days from the log: a quality, descent or
  hike session planned on a day with a run counts as done, and the generator
  (`PlanOptions.doneThisWeek`) doesn't plan that kind again this week; that run stays
  easy. One planned on a day without a run can still move. Inputs key 21.
- Weeks before this was built aren't in the log.

### Steady finish on the shorter long runs too (built 2026-11-01)

- **Why.** With the weekly hours full (the budget binds from about 13 weeks out on the
  test copy), neither time nor load grows; only the hills, the rep length and the hike
  pack do. Per the user, the long runs between long-run weeks (held to
  `normalLongRunMinutes`) get the steady finish as well, so their effort grows too.
- **Rule.** The steady block goes on a long run at its week's cap (the long-run week's
  maximum, or the shorter cap between), once the longest long run has been reached in
  the current build (`longestReachedOn`: capped long runs at most 42 days apart; an old
  long race doesn't count). It grows 10 min for each such long run since then, at most a
  third of the run and 60 min.
- **Result on the test copy.** From the first 3 h 30 run (mid-March), every build-week
  long run has one: 10, 20, 30 … up to 50 min on the 2 h 30 runs and 60 min on the
  3 h 30 runs. Before, only the 3 h 30 runs had one, 2-3 weeks apart. Plan inputs key
  bumped to 20.

### Long runs like the race (built 2026-11-01)

- **Why (the user's proposal).** For a race much longer than the long run, the long
  run should have the race's hills per km and be run at race effort. For a shorter
  race, the long run stays slower than race pace but keeps the race's hills per km.
- **Hills.** With the course's distance and descent known (`GoalRace.distanceKm`, new),
  the long run's descent, climb and steep descent are at most the race's per km × the
  run's km. This replaces the 0.6 share of the per-hour rate; the full per-hour rate,
  the per-run allowance and the weekly cap still apply. Such a long run takes its hills
  before the descent session (`rank`), since its share is bounded. Without the course's
  hills it's unchanged.
- **Race effort (`raceEffortLongRuns`).** The race lasts at least 2× the longest long
  run and at least 5 h. Then the long run is `raceEffort`, with km at the race's average speed (course km ÷ expected hours),
  which also sizes its distance limit. Once at the time cap it keeps the steady block
  near the end (per the user: a harder finish as soon as the cap is reached), a notch
  above race effort. Below the gate, it's easy plus the steady block, as before.
- **Ramp (`raceEffortShare`).** Per the user, for races whose effort is above a normal
  long run's. Each race-effort long run carries a share, 0 to 1 over the 12 weeks
  (`RACE_EFFORT_RAMP_WEEKS`) before the specific weeks, by weeks to race so re-plans
  keep each week's step. The generator moves the long run's speed from the usual
  (`speedKmh`) to the race's with it; the UI moves the heart-rate band
  (`raceEffortBand`) from the athlete's normal long runs (`longRunHeartRate`: median
  average heart rate of runs of 75 min or more in the 90 days before the ramp's start,
  `Plan.raceEffortRampFrom`, races left out) to the race band. Only up: with normal
  long runs at or above race effort (the user's, for a 12-13 h race) it's race effort
  all along. History runs now carry `avgHrBpm` (moving-time average; cache version 3). The hours gate stands in for "race effort under LT1": the generator has no
  thresholds, and a 5 h+ race is under LT1 for practically everyone.
- **Heart rate.** `IntensityTargets.race`: race heart rate − 5 to race heart rate,
  capped at LT1. Copy says race effort the whole way and to slow down as heart rate
  drifts; still no pace targets.
- **Deloads.** Capping the long run lowered the week's planned hills, and the week after
  a deload grew from the deload's total or one run's allowance (the long run's), so the
  peak weeks fell about 25%. Now the week after a lighter week can return to the last
  build week's hills and grows from there. This holds for a lighter week just run as
  well: the first planned week may return to the level of the week before it.
- **Result on the test copy.** 3 h 30 long runs plan about 1,000 m (race density,
  was 1,350 m); peak weekly descent about 2,000 m (was 1,980 m), with descent sessions
  and uphill intervals taking the rest. Plan inputs key bumped to 19 (adds the course
  distance).

### Hills per hour grow; race week short (built 2026-11-01)

- **Why.** Once the long run reaches its time cap, the per-hour limits (90th percentile
  of the athlete's m/h; long runs get 0.6 of it) were what stopped the hills growing:
  long runs stuck at about 900 m. Per the user, all hill limits should grow.
- **From what was run.** `planOptionsFromHistory(past, today)` takes the hill rates as
  the larger of all runs' p90 and 1.1 × the last 30 days' p90.
- **In the plan's future weeks.** The generator multiplies the rates by 1.1 for each
  build week ahead, the same step as the weekly totals.
- **Ceiling (`HILLS_PER_HOUR_MAX_GROWTH`).** The growth stops at 1.5× today's rates.
  Without it, the per-run allowance (grown from planned long runs) put a long run's
  descent into a 30–50 min run: 2,000 m in a 50-min descent session in the test.
  Re-plans start from what was actually run, so the ceiling moves up as the athlete
  runs it.
- **Result on the test copy.** 3 h 30 long runs plan about 1,350 m (was 900 m), and
  50-min downhill runs about 540 m.
- **Race week.** No long run, and every run is at most `RACE_WEEK_RUN_MAX_MINUTES` (40).
  Before this, half a normal week landed on the two days before the race: 2 × 75 min.
- Plan inputs key bumped to 15.

### Morning notification (on-device, built 2026-10-31)

- Settings › Notifications. The app writes the next 8 days' texts by local date
  (`ui/plan/notificationText.ts`, the Today card's wording) to the Cache API
  (`grade-runner-notify`, `/__notify/schedule`), so the service worker can read
  them without localStorage. `public/notify-sw.js` is imported into the generated
  worker (`workbox.importScripts`). On Chrome's `periodicsync` (tag
  `daily-session`) it shows today's entry once per day, between 6 and 21 local
  time. Clicking it opens Today.
- Chrome grants periodic sync only to installed apps, and it picks the times
  itself (about once a day, from engagement). The timing is best-effort. The
  reliable alternative is server Web Push (a store, VAPID keys, a cron), which
  wasn't built.
- Rest days get nothing. Today's entry is dropped once a run is logged for it.
  "Show the next one now" previews the next entry. Turning it off unregisters the
  tag and deletes the cache.

### Strength sessions and the weighted hike (built 2026-10-23)

What the plan prescribes in its strength sessions, and a weighted uphill
hike in the last weeks (user request, 2026-10-22). Code:
`strengthBlockOf`, `strengthFocuses` and `hikePackPct` in planGenerator.ts;
the exercises in ui/plan/strengthCopy.ts (a barbell and a few dumbbells,
no trap bar).

- **Blocks, by weeks to race** (not plan weeks, since the plan is
  regenerated weekly): heavy until 13 weeks out, leg endurance (ME) in
  the last 12. Uphill Athlete's order is general, then max strength, then
  8-16 weeks of ME; Scott Johnston, who coached both 2025 UTMB winners
  (Evans, Croft), has most athletes add ME in the last 10-16 weeks.
- **Ramp to heavy** (user request, 2026-10-23): two levels each of
  10-12, 8 and 6 reps, getting heavier, then heavy from level 6. The level
  comes from strength actually done since `strengthStartedOn` (set with the
  first plan): +1 for a week with a session, -0.5 for a week without, so a
  three-week break from heavy drops back to the 6-rep stage, not to the
  start (strengthRamp.ts). Ahead of today the plan assumes its sessions
  get done. The ramp replaces the heavy and maintenance sessions while it
  lasts, in any block.
- **Heavy**: 4-6 reps at about 85% 1RM. The best evidence for running
  economy: near-maximal loads beat lighter ones and jumps alone (Eihara et
  al. 2022), and heavy plus jumps improved economy late in a 90 min run
  (Zanini et al.). Combining methods may add a little, low certainty
  (Llanos-Lagos et al. 2024). The second weekly session adds jumps.
- **ME block**: one easy run a week becomes a weighted hike (counts as
  running; a gym circuit counts as strength). Pack from 5% of body weight,
  +1% every two weeks, capped at 10% (iRunFar on Johnston: beginners 5%,
  elites 12-15%; a 2023 study found more than 10% changed trail runners'
  biomechanics). Strength in hike weeks is maintenance (2 heavy sets,
  Spiering et al. 2021) plus jumps; weeks without a hike get the gym ME
  circuit instead. No peer-reviewed trial of ME work for trail running
  was found: it rests on coaching practice.
- **Counts**: two sessions in build weeks (the athlete's setting), one in a
  deload or Hold week, one short session early in the taper week, none in
  race week or the easy weeks after a race.
- **Spacing**: the quality run avoids the day after strength when it can;
  the hike avoids the days next to the long run, then strength days.
- **Done**: strength and hikes tick off by hand or from Strava
  (WeightTraining etc., and Hike); a hike logged as a run counts too (and its time enters the run library).
  A session done on another day ticks the nearest open one that week, past days included: a
  mid-week re-plan keeps the week's strength days before today (user request, 2026-10-24).
  The schedule then shows it on the day it was done. A hand tick made on another day of the
  session's week counts as done that day (`tickDate`), so a late tick moves the session to
  today (user request, 2026-11-04); a past week's tick stays on its planned day.

### Open questions

- Is the per-run fitness index noise low enough (stage 2's gate)? This decides
  whether the plan can be adaptive at all or stays a fixed-ramp plan.
  *Status (2026-10-21):* fitness quiet enough at block level where blocks
  have flat running, validity not yet shown; durability no-go, so only the
  fitness side can adapt the plan.
- Strava terms: does per-athlete fitting count as an "AI model"? Can
  population priors use other athletes' Strava data?
- How should cross-training count toward the mechanical channel (zero, as
  in most apps) and toward the ramp?
- Units shown to the athlete: own load units, or something familiar (time,
  grade-adjusted km)?

Sources: [HRV-guided training and VO2max meta-analysis](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC7663087/), [HRV-guided training meta-analysis 2021](https://pubmed.ncbi.nlm.nih.gov/34489178/), [Heikura 2015, HRV-guided training in recreational runners](https://jyx.jyu.fi/handle/123456789/45036), [Plews-group thesis on rolling ln rMSSD](https://openrepository.aut.ac.nz/handle/10292/7122), [Frandsen et al. 2025, single-session spikes](https://pmc.ncbi.nlm.nih.gov/articles/PMC12421110), [Kontro et al. 2025, three-dimensional impulse-response](https://arxiv.org/abs/2503.14841v2), [Imbach et al. 2022, dose-response vs ML](https://pmc.ncbi.nlm.nih.gov/articles/PMC8799698), [Smyth & Lawlor 2021, marathon tapers](https://pmc.ncbi.nlm.nih.gov/articles/PMC8506252), [Taper summary incl. Bosquet 2007 (secondary)](https://thresholdlab.beehiiv.com/p/issue-19-the-science-of-tapering), [Strava API changes (TechRadar)](https://www.techradar.com/health-fitness/strava-could-soon-stop-working-with-some-of-your-third-party-apps-heres-what-you-need-to-know), [Strava API changes (TechRepublic)](https://techrepublic.com/article/news-strava-api-scraping-crackdown), [Spiering et al. 2021, minimal dose to maintain performance](https://pubmed.ncbi.nlm.nih.gov/33629972/), [Recreational 24 h ultra runners vs marathoners (2012)](https://doaj.org/article/ca79d520a7254fec87c26c7a14a4cb2d), [Training volume in elite 100 km runners](https://iris.unige.it/retrieve/e268c4cb-e0ee-a6b7-e053-3a05fe0adea1/2015OAJSM.pdf), [Polarized vs pyramidal in recreational marathoners](https://observatorio-cientifico.ua.es/documentos/6a81a772926b1d60e686fd55), [Downhill-running muscle damage in trail runners (2026)](https://pmc.ncbi.nlm.nih.gov/articles/PMC12846201), [Repeated bout effect, downhill running](https://pmc.ncbi.nlm.nih.gov/articles/PMC9189713), [Hoffman et al. 2015, ultramarathon health and finishing](https://sportsmedicine-open.springeropen.com/track/pdf/10.1186/s40798-015-0040-x), [Factors in completing a 161 km ultra](https://lida.sport-iat.de/ta/Record/4025226?lng=de), [Muscle, neuromuscular and cardiac damage in trail running: systematic review](https://zaguan.unizar.es/record/170428?ln=en), [Heavy resistance vs plyometrics meta-analysis 2022](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC9653533/), [Llanos-Lagos et al. 2024, strength methods and running economy](https://link.springer.com/article/10.1007/s40279-023-01978-y), [iRunFar: Scott Johnston's focus on muscular endurance](https://www.irunfar.com/coaching-the-2025-utmb-champions-scott-johnstons-focus-on-muscular-endurance), [Uphill Athlete: muscular endurance](https://uphillathlete.com/strength-training/muscular-endurance-for-mountain-athletes/), [Zanini et al., strength training and durability RCT](https://www.citedrive.com/en/discovery/strength-training-improves-running-economy-durability-and-fatigued-high-intensity-performance-in-well-trained-male-runners-a-randomized-control-trial), [Strength and ultra running (review summary)](https://runningmagazine.ca/trail-running/is-muscle-damage-the-biggest-obstacle-for-your-upcoming-ultra/)
