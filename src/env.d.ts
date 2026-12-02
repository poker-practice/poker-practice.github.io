// The app's build-time settings (Vite `VITE_*` variables).
interface ImportMetaEnv {
  /** Where the bots' data is served from, instead of the Worker (development). */
  readonly VITE_DATA_URL?: string;
}
