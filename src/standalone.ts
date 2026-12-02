// True in the installed iPhone app (opened from the Home Screen). `?standalone=1`
// pretends so in a browser tab, for testing.
export const standalone =
  (navigator as Navigator & { standalone?: boolean }).standalone === true ||
  new URLSearchParams(location.search).get("standalone") === "1";

// Lets CSS style the installed app on its own (see .standalone rules).
if (standalone) document.documentElement.classList.add("standalone");
