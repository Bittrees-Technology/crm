import Link from "next/link";

export default function DisabledState({
  title,
  children,
  links,
}: {
  title: string;
  children: React.ReactNode;
  links: { href: string; label: string }[];
}) {
  return (
    <main className="integration-page">
      <header>
        <Link href="/">← CRM</Link>
        <h1>Local AI</h1>
        <p>Use this area to manage the CRM’s local AI connections.</p>
      </header>
      <section className="integration-card">
        <h2>{title}</h2>
        {children}
        <p>
          CRM administrators control this feature. Ask them to enable it for
          this CRM environment, then return here. If you expected it to be
          available already, share this page and the environment with your CRM
          administrator.
        </p>
        <nav aria-label="Local AI navigation">
          {links.map((link) => (
            <span key={link.href}>
              <Link href={link.href}>{link.label}</Link>{" "}
            </span>
          ))}
        </nav>
      </section>
    </main>
  );
}
