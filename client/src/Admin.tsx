import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BackIcon, ChartIcon, ChevronIcon, PersonIcon, ShieldIcon } from "./icons";
import { tr } from "./i18n";
import { currentRole } from "./role";
import { UsagePanel } from "./Usage";
import { RolesPanel, UsersPanel } from "./Users";

export type AdminSectionId = "dashboard" | "users" | "roles";

const LAST_SECTION = "mirrormix.admin";

interface AdminSection {
  id: AdminSectionId;
  name: string;
  Icon: () => ReactNode;
  render: () => ReactNode;
  /** Who the section is for. Both used to be sections of 设置, with these same two rules. */
  shown: () => boolean;
}

/** 管理员's menu entries, in the order they are listed. */
const SECTIONS: AdminSection[] = [
  {
    id: "dashboard",
    // Named the same in both languages: the word is used as it is in Chinese interfaces too.
    name: "Dashboard",
    Icon: ChartIcon,
    render: () => <UsagePanel />,
    shown: () => currentRole() !== "member",
  },
  {
    id: "users",
    get name() {
      return tr("用户管理", "Users");
    },
    Icon: PersonIcon,
    render: () => <UsersPanel />,
    shown: () => currentRole() !== "member",
  },
  {
    // Roles used to be a block inside 用户管理; they are a page of their own, beside it (2026-12-29).
    id: "roles",
    get name() {
      return tr("角色管理", "Roles");
    },
    Icon: ShieldIcon,
    render: () => <RolesPanel />,
    shown: () => currentRole() !== "member",
  },
];

/** The sections this person may open. A 用户管理 user has none, so 管理员 is not offered to them at all. */
export const adminSections = (): AdminSection[] => SECTIONS.filter((section) => section.shown());

export const adminShown = (): boolean => adminSections().length > 0;

/**
 * 管理员. Laid out like 我的插件: on a computer the menu on the left and the chosen section beside it; on a phone a
 * page listing the sections, each opening as a page of its own.
 */
export function AdminDialog({
  variant = "desk",
  onClose,
}: {
  /** "desk": a computer's page beside the left bar. "page": the phone's page, opened from 设置. */
  variant?: "desk" | "page";
  onClose: () => void;
}) {
  const page = variant === "page";
  const list = adminSections();
  // The computer's page reopens on the section used last (per browser); the phone starts from its list.
  const [chosen, setChosen] = useState<AdminSectionId | null>(() => {
    if (page) return null;
    try {
      return (localStorage.getItem(LAST_SECTION) as AdminSectionId | null) ?? null;
    } catch {
      return null;
    }
  });
  const pickOnDesk = (id: AdminSectionId) => {
    setChosen(id);
    try {
      localStorage.setItem(LAST_SECTION, id);
    } catch {
      /* private mode: remembered for this visit only */
    }
  };

  // A phone page opened from the list is a history entry, so the back gesture returns to the list.
  const subEntry = useRef(false);
  const openSection = useCallback(
    (id: AdminSectionId) => {
      setChosen(id);
      if (!page || subEntry.current) return;
      try {
        window.history.pushState({ mirrormix: "admin-section" }, "");
        subEntry.current = true;
      } catch {
        /* no history here: the back button still works */
      }
    },
    [page],
  );
  const closeSection = useCallback(() => {
    if (subEntry.current) window.history.back();
    else setChosen(null);
  }, []);
  useEffect(() => {
    if (!page) return;
    const onPop = () => {
      if (!subEntry.current) return;
      subEntry.current = false;
      setChosen(null);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (subEntry.current) {
        subEntry.current = false;
        window.history.back();
      }
    };
  }, [page]);

  const empty = <p className="blank">{tr("这台电脑的管理员功能在这里，当前账号看不到任何一项。", "The admin sections for this computer live here; this account can see none of them.")}</p>;

  if (page) {
    const current = list.find((section) => section.id === chosen) ?? null;
    if (current) {
      return (
        <section className="settings-page is-sub" aria-labelledby="admin-title">
          <header className="settings-head settings-subhead">
            <button type="button" className="icon-button settings-back" aria-label={tr("返回管理员", "Back to Admin")} onClick={closeSection}>
              <BackIcon />
            </button>
            <div>
              <h2 id="admin-title">{current.name}</h2>
            </div>
          </header>
          <div className="settings-body">{current.render()}</div>
        </section>
      );
    }
    return (
      <section className="settings-page is-sub" aria-labelledby="admin-title">
        <header className="settings-head settings-subhead">
          <button type="button" className="icon-button settings-back" aria-label={tr("返回设置", "Back to settings")} onClick={onClose}>
            <BackIcon />
          </button>
          <div>
            <h2 id="admin-title">{tr("管理员", "Admin")}</h2>
          </div>
        </header>
        <div className="settings-body">
          {list.length === 0 ? (
            empty
          ) : (
            <ul className="mine-cards">
              {list.map(({ id, name, Icon }) => (
                <li key={id}>
                  <button type="button" className="mine-card" onClick={() => openSection(id)}>
                    <span className="mine-card-head">
                      <span className="mine-card-icon">
                        <Icon />
                      </span>
                      <strong>{name}</strong>
                      <span className="mine-card-caret">
                        <ChevronIcon />
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    );
  }

  const shown = list.find((section) => section.id === chosen) ?? list[0] ?? null;
  return (
    <div className="plugin-desk">
      <nav className="plugin-desk-nav" aria-label={tr("管理员", "Admin")}>
        <header className="plugin-desk-head">
          <h2>{tr("管理员", "Admin")}</h2>
        </header>
        <ul className="plugin-desk-list">
          {list.map(({ id, name, Icon }) => (
            <li key={id}>
              <button
                type="button"
                className={shown?.id === id ? "plugin-desk-item active" : "plugin-desk-item"}
                aria-current={shown?.id === id ? "page" : undefined}
                onClick={() => pickOnDesk(id)}
              >
                <span className="plugin-desk-icon">
                  <Icon />
                </span>
                <span className="plugin-desk-text">
                  <strong>{name}</strong>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <section className="plugin-desk-main" aria-labelledby="admin-title">
        {shown ? (
          <>
            {/* The section starts right at its own content: the menu beside it already names it and says what it
                does. The name stays for screen readers. */}
            <h2 id="admin-title" className="visually-hidden">
              {shown.name}
            </h2>
            <div className="plugin-desk-body">{shown.render()}</div>
          </>
        ) : (
          empty
        )}
      </section>
    </div>
  );
}
