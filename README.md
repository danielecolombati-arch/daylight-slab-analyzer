# Daylight Slab Analyzer

A browser app that computes the **Daylight Factor (DF)** and natural illuminance on the interior floor slabs of a **Rhino (.3dm)** model. Nothing to install, and your file never leaves your computer.

![sky](https://img.shields.io/badge/sky-CIE%20overcast-e0892b) ![license](https://img.shields.io/badge/license-MIT-lightgrey)

## How to use

1. **Load the model**: drop a `.3dm` file (or try the sample model).
2. **Assign layers**:
   - **Massing (open façade)**: for early-stage models made only of closed polysurfaces, one per storey, with no slabs or glass. Each solid's underside is that floor's slab and its top is the ceiling (both opaque). The vertical faces are left **open** (τ = 1), so only floors, ceilings and surrounding buildings block light: the massing's daylight potential. Lower τ on the layer to test an assumed façade (≈0.6 mostly glazed, ≈0.35 half glazed). Layers named like *mass*, *volume*, *option* or *opt01* get this role automatically
   - **Slab**: surfaces where daylight is measured (the grid is built on upward-facing horizontal faces)
   - **Opaque**: walls, ceilings, context and obstructions, with a **reflectance** (empty = auto by orientation: floors 0.2, walls 0.5, ceilings 0.7)
   - **Glass**: lets light through with a **transmittance** (default 0.70)
   - If no layer looks like a slab, the app picks the visible layer that looks most like stacked floors, never a site/context layer (site, road, beach, plot, green, trees…)
   - If the grid would exceed 400,000 points, the spacing is raised automatically and the status line says so
   - **Core (excluded)**: stairs, lifts and shafts. They block light like opaque layers, but the floor area inside them is left out of all results, so percentages refer to usable floor area only. A core can be modelled as a closed volume, as shaft walls (door openings are fine), or as a flat patch drawn on the slab
   - **Ignore**: excluded from the calculation

   Each layer also has an **On** switch that starts as in your Rhino file: layers switched off there (including sub-layers of a switched-off parent) stay off, and objects hidden in Rhino are left out. Off layers are neither shown nor calculated; tick them to include them.

   Roles and typical reflectances are suggested from layer names (`SLABS`, `Glass`, `Core`, `Stairs`, `Lift`, `Grass`, `Context`…).
   The reflectance (ρ) and transmittance (τ) columns appear when **Advanced settings** is open.
3. **Building use & location**: Residential / Office / Industrial; Tirana is the default location, or drop an `.epw` file for any other city.
4. **Run**: **Daylight**, **Direct sun** and **Solar radiation**, each on its own (they reuse the same grid). The calculation uses every CPU core.
5. **Results**, written for everyone: how many floors have good daylight, the share of floor area reaching the target (DF 2% for residential, the first lux line for office/industrial), the darkest floors with a one-line suggestion, and a green / amber / red list of floors (click one to see it). **More detail** opens the bands, room targets and per-floor table; **Download Excel** gives a workbook with *Summary*, *Per floor*, *Sun & radiation* and *All points* tabs.
6. **Exploded image** and **Compare massing options**: collapsible sections, see below.

**Advanced settings** (collapsed) holds the values that come from the standards and normally need no change: DF lines (0.5 / 1 / 2 / 3%, or 300 / 500 / 750 lx), median diffuse illuminance from the location, True North, minimum sun altitude, model units, work plane height (0.85 m; 0.75 m for offices), ground reflectance 0.2, quality (Medium), the two point filters, and the grid spacing, which is automatic: 0.5 m, coarser only for very large floor areas (about 150,000 points at most).

### Preparing the Rhino file

The app reads the **render meshes** saved in the file. If some polysurfaces are missing:

- save the file after viewing it in *Shaded* or *Rendered* mode, and **don't** use *Save Small*;
- or convert the geometry with `_Mesh` before saving.

Model units (mm, cm, m…) are read from the file and can be overridden from the *Units* menu.

## Location

The Daylight Factor does not depend on location: it is a ratio under a standard overcast sky. What depends on location is **how many lux a given DF corresponds to**, through the median external diffuse horizontal illuminance during daylight hours (*E<sub>v,d,med</sub>*, EN 17037). The location therefore shifts the thresholds and the lines.

- **Default: Tirana-Laprake, Albania**, from an EPW file built into the app (`data/`; median diffuse illuminance 14,900 lx), so sun hours and radiation work without uploading anything.
- **`.epw` weather file** for any place worldwide (free from [climate.onebuilding.org](https://climate.onebuilding.org/)). The app takes the median diffuse horizontal illuminance over the hours with the sun above the horizon. If the file has no illuminance data, it estimates it from diffuse radiation × 120 lm/W.
- **33 European capitals** with the official values of EN 17037 Table A.3 (e.g. Rome 19,200 lx, London 14,100 lx, Oslo 12,400 lx).
- **Manual value**.

## Building use and threshold lines

The building use sets the work plane height and the **threshold lines** drawn on each floor plan:

| Use | Lines | Source |
|---|---|---|
| Residential | DF 0.5% · 1% · 2% · 3% → very dark / poor / moderate / generally acceptable / good | design guideline; room targets (kitchen 200 lx, living room 150 lx, bedroom 100 lx) from the UK National Annex to EN 17037 are listed with their DF at the site |
| Office | 300 office · 500 continuous desk work | EN 17037 minimum and medium levels |
| Industrial | 300 · 500 · 750 | EN 17037 minimum, medium and high levels |

Thresholds can be edited and each line can be switched off. Inside a line there is enough daylight for that use. Areas outside the lines suit services, cores, bathrooms and storage. A room complies when at least half of its floor area is inside the right line.

For each floor the app reports the m² and percentage inside each line, mean and median DF, the EN 17037 level reached by the whole floor, and, for projects in Italy, a reminder of D.M. 5/7/1975 (mean DF ≥ 2% per room).

## Direct sun and solar radiation

With the **Sun hours** and **Radiation** buttons, each floor point also gets:

- **Direct sun hours** on **21 March, 21 June and 21 December** (10-minute steps) and over the **whole year** (hourly sun positions grouped into 1.5° bins). Sun through glazing counts; any opaque obstruction blocks it.
- **EN 17037 sunlight exposure (indicative):** share of the floor with ≥ 1.5 h (minimum), ≥ 3 h (medium) and ≥ 4 h (high) of sun on 21 March, above a minimum sun altitude you can set. The standard checks one point per dwelling at the window; the app shows the whole floor.
- **Solar radiation reaching the floor (kWh/m²)** for the **year**, **summer** (Jun–Aug) and **winter** (Dec–Feb): direct sun from the EPW direct-normal radiation, reduced by glass transmittance, plus diffuse sky radiation (DF × diffuse horizontal radiation; if the Daylight Factor has not been run, a quick sky calculation is done instead). Beam light reflected inside the room is not included. Needs an **EPW** file.

Set **True North** before running: type it (degrees counter-clockwise from the model +Y axis, as in Ladybug), use the ±15° buttons, or **drag the compass** in the bottom-left corner of the viewer to point at north (Shift snaps to 15°). If you change north after running Sun hours or Radiation, the app warns you to run them again. The map toolbar gets *Sun h* and *kWh/m²* modes with a period selector; per-floor tables, CSV columns and the exploded axonometric follow the selected mode.

Checks (`npm test`): an open point gets 12.0 h on 21 March, 15.2 h on 21 June and 9.0 h on 21 December at 42° N; annual global horizontal radiation rebuilt from the EPW matches the file within 1%; glass with τ 0.6 cuts radiation by 40% without changing sun hours.

## Calculation method

- **Sky**: CIE standard overcast sky, `L(γ) = Lz·(1 + 2 sin γ)/3`.
- **Monte Carlo path tracing** from each grid point over the hemisphere, with stratified cosine sampling and diffuse inter-reflections (unbiased Russian roulette with probability ρ).
- **Ground**: Lambertian plane with reflectance ρg lit by the sky.
- **Glass**: specular transmission with constant τ (no angular dependence, so it slightly overestimates light at grazing angles).
- **BVH** written from scratch (`src/engine.js`), dependency-free, also usable in Node.
- **Filters**: points with nothing overhead are treated as outdoor; points inside walls or solids are detected with rays along the 6 axis directions; core points are found by ray parity (closed volumes), a downward ray (flat patches) or 8 horizontal rays (shaft walls).
- Results are lightly smoothed (3×3 average on the grid) to reduce Monte Carlo noise.

Checks (`npm test`): an unobstructed horizontal point gives DF = 100%; an unobstructed vertical surface gives ≈ 49.6% (39.6% sky + 10% ground); the BVH matches brute force.

> ⚠️ Results are indicative and meant for design. For formal submissions, verify them with validated software (Radiance/Honeybee, DIALux, etc.).

## Running in restricted viewers

The app has no external runtime dependencies: three.js and rhino3dm are bundled in `vendor/`, and the default weather file in `data/` (stored as `.txt` because some hosts refuse the `.epw` extension). If the browser or embedding viewer has WebGL turned off, the 3D view and the exploded image are unavailable and the app says so, but uploading, layers, all calculations, the results panel and the CSV export keep working.

## Development

```bash
npm install          # only for tests (three, rhino3dm, playwright-core)
npm test             # engine tests in Node
npx serve .          # or any static server, then open http://localhost:3000
```

```
index.html            user interface
src/app.js            three.js viewer, .3dm import, UI, results
src/engine.js         BVH, DF path tracing, sensor grid
src/worker.js         Web Worker for parallel computation
src/climate.js        location: EN 17037 table, EPW reader, sun position
src/sun.js            sun samples for sun hours and radiation
src/contour.js        threshold lines (marching squares)
src/exploded.js       exploded axonometric export
src/demo.js           procedural sample model
vendor/rhino3dm/      rhino3dm.js + wasm (reads .3dm files)
vendor/three/         three.js r187 and the addons used (viewer, 3DM loader, fat lines)
data/                 built-in Tirana-Laprake EPW (default location)
test/                 engine tests, end-to-end test, sample .3dm generator
```

## Roadmap

- Automatic room detection and per-room compliance
- Angle-dependent glass transmittance and frame factor
- Climate-based daylight (sDA, ASE, UDI) from EPW files
- PDF report

## License

MIT

## Comparing massing options

Put each option on its own layer (one closed solid per storey) with the **Massing** role; they can sit in the same place in the model. In **7 · Compare massing options**, tick the options and press **Run comparison**: the Daylight Factor runs for each option in turn, with the other options switched off and everything else (site, context, cores, settings) unchanged. **Rank by** chooses the ranking: **Mean Daylight Factor** (default: the average DF over all the floor area of each option, light quality only, whatever the building size) or an **overall score** that does not penalise larger buildings, built from three measures (DF 2% = well lit, the EN 17037 level for living spaces):

- **A · Daylit area**: m² of floor with at least DF 2%. More lit, sellable area scores higher.
- **B · Average daylight**: mean Daylight Factor of all floors, the light quality whatever the size.
- **C · Daylit minus dark area**: m² with at least DF 2% minus m² below DF 1% (likely to need electric light all day).

Each measure is scaled to 100 for the best option and the overall score is their average (equal weights). A grey thumbnail of each massing, drawn from the saved view angle, sits next to its result. **Download Excel** gives a workbook with *Ranking*, *Diagnosis* (weakest floors, area below target, how to improve) and *Per floor* tabs; a **comparison chart** (PNG, also shown in the panel) shows the options as stacked bars of floor area per daylight band, best first, plus a floor-by-floor map (green / amber / red by the share of each floor reaching DF 2%); and **All (.zip)** adds an exploded image of each option when that box is ticked (DF map by default).

## Saved view

**Save view** in the toolbar stores the current camera angle (it is kept in this browser for later visits). **Saved view** brings the camera back to it, and with **Use the saved view angle** ticked, the exploded images (single and in the comparison) all use that angle, so the options can be compared side by side.

## Exploded image spacing and labels

**Automatic floor separation** (on by default) spaces the floors from the view angle and the floor footprint so that no floor hides the one below; the image grows taller (up to about 40 megapixels) to keep the floors large. Untick it to set the separation by hand.


Level labels adapt to the spacing between floors: full detail when there is room, a compact or one-line version (coloured chips with the share of floor area in each band) when floors are close, and, if needed, the labels are spread out with leader lines. The image grows wider or taller rather than letting text overlap.

