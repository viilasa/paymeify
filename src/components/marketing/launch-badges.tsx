// "Featured on" badges in one row that scrolls sideways, for the site's footer.
// Added by /launch-submit when a launch site asks for its badge. To add one, append a row to BADGES
// with the site's own embed code (its link, image and any rel it asks for); nothing else changes.
//
// The strip takes the footer's background (it sets none of its own), shows every badge at full
// opacity, pauses on hover, and stops moving for visitors who prefer reduced motion.

type Badge = {
  /** The listing or site the badge links to, exactly as in the site's embed code. */
  href: string;
  /** Badge image URL from the embed code. Pick the light or dark variant that stands out on the footer. */
  src: string;
  alt: string;
  width?: number;
  height?: number;
  /** Keep the rel the site's embed code uses (some require a followed link: then leave it out). */
  rel?: string;
};

export const BADGES: Badge[] = [
  {
    href: "https://doitlaunch.com/products/paymeify",
    src: "https://doitlaunch.com/badge.png",
    alt: "Launched on Do It Launch",
    width: 200,
    height: 54,
    rel: "noopener noreferrer",
  },
  {
    href: "https://peerpush.com/p/paymeify",
    src: "https://peerpush.com/p/paymeify/badge.png",
    alt: "Paymeify on PeerPush",
    width: 230,
    height: 54,
    rel: "noopener noreferrer",
  },
];

const CSS = `
.ldk-badges{overflow:hidden;padding:16px 0}
.ldk-badges__track{display:flex;width:max-content;animation:ldk-badges-scroll var(--ldk-badges-speed) linear infinite}
.ldk-badges:hover .ldk-badges__track,.ldk-badges:focus-within .ldk-badges__track{animation-play-state:paused}
.ldk-badges__item{flex:none;display:flex;align-items:center;margin-right:24px;opacity:1}
.ldk-badges__item img{display:block;height:40px;width:auto;max-width:none}
@keyframes ldk-badges-scroll{to{transform:translateX(-50%)}}
@media (prefers-reduced-motion:reduce){.ldk-badges{overflow-x:auto}.ldk-badges__track{animation:none}.ldk-badges__copy{display:none}}
`;

function Row({ copy }: { copy?: boolean }) {
  return BADGES.map((b) => (
    <a
      key={(copy ? "copy-" : "") + b.href}
      className={copy ? "ldk-badges__item ldk-badges__copy" : "ldk-badges__item"}
      href={b.href}
      target="_blank"
      rel={b.rel}
      aria-hidden={copy || undefined}
      tabIndex={copy ? -1 : undefined}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={b.src} alt={copy ? "" : b.alt} width={b.width} height={b.height} loading="lazy" />
    </a>
  ));
}

export function LaunchBadges() {
  if (BADGES.length === 0) return null;
  return (
    <div className="ldk-badges" aria-label="Featured on">
      <style>{CSS}</style>
      <div className="ldk-badges__track" style={{ ["--ldk-badges-speed" as string]: `${Math.max(20, BADGES.length * 4)}s` }}>
        <Row />
        <Row copy />
      </div>
    </div>
  );
}
