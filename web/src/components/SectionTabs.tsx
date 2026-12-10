// Unified tabbed headers for grouped top-level sections (Integrations, Activity).
// Every underlying route (/packs, /mounts, /software, /jobs, /usage) remains directly addressable.
import { t } from "../i18n";
import { Link, useRouter } from "../lib/router";
import { Icon, type IconName } from "./Icon";

interface SubTab {
  path: string;
  label: string;
  icon: IconName;
}

function SubNav({ label, tabs }: { label: string; tabs: SubTab[] }) {
  const { path } = useRouter();
  return (
    <nav className="subtabs" aria-label={label}>
      {tabs.map((tab) => {
        const active = path === tab.path || path.startsWith(`${tab.path}/`);
        return (
          <Link
            key={tab.path}
            to={tab.path}
            className={active ? "subtab subtab-on" : "subtab"}
            aria-current={active ? "page" : undefined}
          >
            <Icon name={tab.icon} size={15} />
            <span>{tab.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

export function IntegrationsTabs() {
  return (
    <SubNav
      label={t("common.app.nav.integrations")}
      tabs={[
        { path: "/packs", label: t("common.app.tabs.providers"), icon: "key" },
        { path: "/mounts", label: t("common.app.tabs.mounts"), icon: "plug" },
        { path: "/software", label: t("common.app.tabs.software"), icon: "package" },
      ]}
    />
  );
}

export function ActivityTabs() {
  return (
    <SubNav
      label={t("common.app.nav.activity")}
      tabs={[
        { path: "/jobs", label: t("common.app.tabs.jobs"), icon: "list" },
        { path: "/usage", label: t("common.app.tabs.usage"), icon: "chart" },
      ]}
    />
  );
}
