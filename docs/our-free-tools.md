# Our free tools

The home page section titled **Our free tools** is reserved for browser tools made by Audio Software Hub. Directory cards, including free products made by other companies, remain in the existing catalog sections. There is no separate tools landing page.

The first tool is Synth Micro-Studio at `/synth-micro-studio`. The source is `C:\Users\Alistair\work\synth-micro-studio`. This site commits its production Vite bundle under `public/synth-micro-studio`, and `next.config.js` rewrites the short route to its `index.html`. The bundle uses `/synth-micro-studio/` as its base so its JavaScript, CSS, audio worker, and AudioWorklet files resolve under the same path.

The site fonts are packaged locally with `@fontsource` in `app/layout.tsx`. This preserves Inter and Space Grotesk without making the production build fetch Google Fonts.

To refresh the bundle, run this from the synth source before changing this site's files.

```powershell
npm.cmd test
npm.cmd run build -- --base=/synth-micro-studio/
```

Copy the five generated files from `synth-micro-studio\dist` to this repo's `public\synth-micro-studio`, replacing previous generated files. Keep the hashed files and `index.html` in the same folder structure. Run `pnpm.cmd build` here. Test `/` and `/synth-micro-studio` at desktop and mobile widths in Chromium and Firefox before deployment. The existing `src` in the synth repo remains the editable source. The site's `public` copy is a built release artifact.

The Home section and navbar link live in `app/page.tsx` and `components/Navbar.tsx`. Add later in-house tools as new cards in this section, with distinct routes and their own built assets. Avoid adding catalog products to this section.

## December 2026 deployment note

The production Vercel team was returning HTTP 402 `DEPLOYMENT_DISABLED` while the 30-day CDN request count was 1,073,386 against 1,000,000 included requests. Verify the actual domain after every deployment. A successful build or source push does not imply the domain is serving traffic while this account restriction remains.
