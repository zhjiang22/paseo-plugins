/**
 * Inline brand mark for sidebar and Command Center surfaces. Mirrors
 * assets/icon.svg (filterless so it renders in the plugin host's SVG surface;
 * the gradient id is unique to avoid collisions with other inline icons).
 */
export const IM_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="paseoImTile" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#14B8A6"/>
      <stop offset="0.46" stop-color="#0EA5E9"/>
      <stop offset="1" stop-color="#4F46E5"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="512" height="512" rx="112" fill="url(#paseoImTile)"/>
  <rect x="120" y="164" width="272" height="196" rx="64" fill="#FFFFFF"/>
  <path d="M168 342 L156 420 Q153 435 169 426 L234 356 Z" fill="#FFFFFF"/>
  <circle cx="200" cy="262" r="21" fill="#38BDF8"/>
  <circle cx="256" cy="262" r="21" fill="#2DD4BF"/>
  <circle cx="312" cy="262" r="21" fill="#FBBF24"/>
</svg>`;
