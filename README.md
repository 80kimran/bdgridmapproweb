# BD Grid Map Pro (website)  -  repository `bdgridmapproweb`
Site: https://80kimran.github.io/bdgridmapproweb/    (set Settings > Pages > Source = "GitHub Actions")

| File | What it is |
|------|-----------|
| `index.html` | the app (map, converter, profile drawer, Upgrade to Pro) |
| `view.html` | the page a live-location link opens |
| `live-web.js` | sign in / monitor / pay code of the website (Firebase project `bdgridmappro`) |
| `manifest.webmanifest`, `sw.js`, `icon-*.png` | "Add to Home screen" (orange PRO badge) |
| `.github/workflows/pages.yml` | publishes the site |

Its saved data (sign-in, settings) is separate from any other site on 80kimran.github.io.
The token server and the Firebase rules are in the app repository `bdgridmappro` (folders `server/`, `firebase/`, `docs/`).
