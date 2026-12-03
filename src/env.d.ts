// The app's build-time settings (Vite `VITE_*` variables).
interface ImportMetaEnv {
  /** Where the bots' data is served from, instead of the Worker (development). */
  readonly VITE_DATA_URL?: string;
  /** The manifest to read instead of data-version.ts's (a trial export, for
   *  testing: tools/export/export.ts with table keys prints its name). */
  readonly VITE_MANIFEST?: string;
}
