"use client";

import { useState } from "react";
import Image from "next/image";

// CoinGecko image ids of logos drawn in dark ink on a transparent background, which
// disappear on the dark UI: 0x, Civic, Conflux, Golem, Jito, Numeraire, Ondo.
const DARK_ARTWORK = /coin-images\.coingecko\.com\/coins\/images\/(863|788|13079|542|33228|752|26580)\//;

/**
 * Token logo from stored CoinGecko metadata. Decorative only (identity is the
 * canonical token), so it has empty alt text; a missing or failed image falls
 * back to a monogram and never shows a broken-image icon.
 */
export function TokenLogo({ src, symbol, size = 28 }: { src: string | null | undefined; symbol: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const style = { width: size, height: size, fontSize: Math.round(size * 0.4) };
  if (!src || failed) {
    return <span className="token-logo token-logo-fallback" style={style} aria-hidden="true">{symbol.slice(0, 1)}</span>;
  }
  return (
    <span className={DARK_ARTWORK.test(src) ? "token-logo token-logo-light" : "token-logo"} style={style} aria-hidden="true">
      <Image
        src={src}
        alt=""
        width={size}
        height={size}
        unoptimized
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        // An image that failed before hydration never fires onError in React; detect it on mount.
        ref={(image) => {
          if (image && image.complete && image.naturalWidth === 0) setFailed(true);
        }}
      />
    </span>
  );
}
