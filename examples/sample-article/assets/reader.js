(function () {
  "use strict";

  function initCopyButtons() {
    document.querySelectorAll(".copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pre = btn.parentElement && btn.parentElement.querySelector("pre");
        if (!pre) return;
        const text = pre.innerText;
        let copied = false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          try {
            await navigator.clipboard.writeText(text);
            copied = true;
          } catch (_) {
            copied = false;
          }
        }
        if (!copied) {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          try {
            copied = document.execCommand("copy");
          } catch (_) {
            copied = false;
          }
          document.body.removeChild(ta);
        }
        if (copied) {
          const orig = btn.textContent;
          btn.textContent = "Copied";
          setTimeout(() => {
            btn.textContent = orig;
          }, 1600);
        }
      });
    });
  }

  function initTocHighlight() {
    const links = Array.from(document.querySelectorAll(".toc-list a"));
    const targets = links
      .map((a) => {
        const href = a.getAttribute("href");
        return href && href.startsWith("#") ? document.querySelector(href) : null;
      })
      .filter(Boolean);
    if (!targets.length || !("IntersectionObserver" in window)) return;
    const obs = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            links.forEach((l) => l.classList.remove("active"));
            const active = links.find((l) => l.getAttribute("href") === "#" + e.target.id);
            if (active) active.classList.add("active");
          }
        });
      },
      { rootMargin: "-15% 0px -70% 0px" }
    );
    targets.forEach((t) => obs.observe(t));
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      initCopyButtons();
      initTocHighlight();
    });
  } else {
    initCopyButtons();
    initTocHighlight();
  }
})();
