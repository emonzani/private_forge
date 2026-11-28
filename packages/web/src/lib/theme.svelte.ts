let theme = $state<"dark" | "light">(
  typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
);

export const themeStore = {
  get current() {
    return theme;
  },
  toggle() {
    theme = theme === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("pforge_theme", theme);
    } catch {}
  },
};
