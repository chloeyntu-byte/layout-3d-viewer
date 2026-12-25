// One stroke family (1.5 px, round joins, 16 px box) for every kit control.
const svg = (body) => `<svg class="vl3d-kit-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const icons = Object.freeze({
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/>'),
  chevron: svg('<path d="m6 4 4 4-4 4"/>'),
  back: svg('<path d="M10 4 6 8l4 4"/>'),
  columns: svg('<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5"/><path d="M6.25 2.75v10.5M9.75 2.75v10.5"/>'),
  download: svg('<path d="M8 2.5v7.5M4.75 7 8 10.25 11.25 7M3 13.25h10"/>'),
  cube: svg('<path d="M8 1.75 13.5 4.75v6.5L8 14.25 2.5 11.25v-6.5Z"/><path d="M2.5 4.75 8 7.75l5.5-3M8 7.75v6.5"/>'),
  external: svg('<path d="M9.5 2.75h3.75V6.5M13.25 2.75 7.5 8.5M11.25 9.5v3.25a.75.75 0 0 1-.75.75H3.25a.75.75 0 0 1-.75-.75V5.5a.75.75 0 0 1 .75-.75H6.5"/>'),
  close: svg('<path d="m4 4 8 8M12 4l-8 8"/>'),
  settings: svg('<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>'),
  folder: svg('<path d="M2.25 4.25a1 1 0 0 1 1-1h3l1.5 1.5h5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1Z"/>'),
  stop: svg('<rect x="4" y="4" width="8" height="8" rx="1"/>'),
  target: svg('<circle cx="8" cy="8" r="5.25"/><circle cx="8" cy="8" r="1.75"/>'),
  pulse: svg('<path d="M1.75 8h2.5l1.5-4 2.5 8 1.75-5.25 1 1.25h3.25"/>'),
  refresh: svg('<path d="M13 8a5 5 0 1 1-1.6-3.65M13 2.5v3h-3"/>'),
  plug: svg('<path d="M5.75 1.75v3M10.25 1.75v3M4 4.75h8v2.5a4 4 0 0 1-8 0ZM8 11.25v3"/>'),
  eye: svg('<path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8Z"/><circle cx="8" cy="8" r="1.75"/>'),
});
