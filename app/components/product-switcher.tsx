import { ArrowUpRight, Check, ChevronDown } from "lucide-react";
import type { Ref } from "react";
import { productLinks } from "@/lib/product-links";

const links = productLinks("crm");

export function ProductSwitcher({
  summaryRef,
}: {
  summaryRef?: Ref<HTMLElement>;
}) {
  return (
    <details className="product-switcher">
      <summary ref={summaryRef} className="nav-item">
        Bittrees <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <nav aria-label="Bittrees products">
        {links.map(({ id, label, url, current }) =>
          current ? (
            <span key={id} className="nav-item active" aria-current="page">
              {label} <Check size={16} aria-hidden="true" />
            </span>
          ) : (
            <a
              key={id}
              className="nav-item"
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              {label} <ArrowUpRight size={16} aria-hidden="true" />
            </a>
          ),
        )}
      </nav>
    </details>
  );
}
