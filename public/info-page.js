const pageSlug = window.location.pathname.split("/").filter(Boolean).at(-1);
const status = document.querySelector("#info-status");

function isSafeColor(val) {
  return typeof val === "string" && /^#[0-9a-fA-F]{3,8}$/.test(val.trim());
}

async function loadInfoPage() {
  try {
    const [pageResponse, pagesResponse, configResponse] = await Promise.all([
      fetch(`/api/public-pages/${encodeURIComponent(pageSlug)}`),
      fetch("/api/public-pages"),
      fetch("/api/public-config")
    ]);
    const pageResult = await pageResponse.json();
    if (!pageResponse.ok) throw new Error(pageResult.error || "This information page was not found.");
    const [pagesResult, configResult] = await Promise.all([
      pagesResponse.json(),
      configResponse.json()
    ]);
    const basic = configResult.basic || {};
    const theme = configResult.theme || {};
    const siteName = basic.siteName || "Vachana Kranti";
    const brandStrong = document.querySelector(".brand strong");
    const brandSmall = document.querySelector(".brand small");
    if (brandStrong) brandStrong.textContent = theme.navbar?.title || siteName;
    if (brandSmall) brandSmall.textContent = theme.navbar?.tagline || "Information";
    if (theme.appearance) {
      if (isSafeColor(theme.appearance.primaryColor)) {
        document.documentElement.style.setProperty("--green", theme.appearance.primaryColor);
      }
      if (isSafeColor(theme.appearance.backgroundColor)) {
        document.documentElement.style.setProperty("--reader-background", theme.appearance.backgroundColor);
      }
      document.documentElement.style.setProperty("--reader-width", `${Math.min(1400, Math.max(600, Number(theme.appearance.pageWidth) || 900))}px`);
    }
    if (theme.additionalCss && !/<\/?style|<script|@import|javascript:/i.test(theme.additionalCss)) {
      const style = document.createElement("style");
      style.textContent = theme.additionalCss;
      document.head.append(style);
    }
    document.title = `${pageResult.page.title} — ${siteName}`;
    document.querySelector("#info-title").textContent = pageResult.page.title;
    document.querySelector("#info-updated").textContent = `Updated ${new Date(pageResult.page.updatedAt).toLocaleDateString()}`;
    document.querySelector("#info-copy").textContent = pageResult.page.content;
    document.querySelector("#info-content").hidden = false;
    status.hidden = true;
    const linksContainer = document.querySelector("#info-page-links");
    linksContainer.replaceChildren();
    for (const page of pagesResult.pages.filter((item) => item.slug !== pageSlug)) {
      const link = document.createElement("a");
      link.href = `/page/${encodeURIComponent(page.slug)}`;
      link.textContent = page.title;
      linksContainer.append(link);
    }
  } catch (error) {
    status.className = "reader-status reader-error";
    status.textContent = error.message;
  }
}

loadInfoPage();
