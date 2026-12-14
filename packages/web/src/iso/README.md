# iso: the vendored hairline engine

These files are the drawing engine of [hairline](https://github.com/lucasmarkes/hairline)
(`@lucasmarkes/hairline` 0.5.1, MIT, © 2026 Lucas Marques, see `LICENSE`). The package
only exports its finished figures, so the engine is copied here to build our own.

| file        | from hairline        | what it is                                                        |
| ----------- | -------------------- | ----------------------------------------------------------------- |
| `iso.ts`    | `src/core/iso.ts`    | camera, projection and its inverse, rounded prisms, hull, fillet  |
| `motion.ts` | `src/core/motion.ts` | spring, tween, the 700 ms lift curve, reduced motion              |
| `stage.ts`  | `src/core/stage.ts`  | svg helpers, one shared frame loop that sleeps offscreen, pointer |
| `styles.ts` | `src/core/styles.ts` | the zero-specificity stylesheet and the `--hairline-*` theme      |
| `slab.ts`   | `src/slab.ts`        | slabs with a whole lid, and the lip ring                          |

Rules for this folder:

- Keep the files as they are upstream (one import path in `slab.ts` changed), so an
  update is a copy. Our figures live in `../scene`.
- Theme with the `--hairline-plate|hi|edge|mid|lo|stroke` custom properties; the
  app maps them to its own tokens in `styles.css`.
