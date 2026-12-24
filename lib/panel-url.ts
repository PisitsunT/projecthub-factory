/** Where the panel is served; set FACTORY_PANEL_URL for any other domain. */
export const panelUrl = () => (process.env.FACTORY_PANEL_URL ?? "https://projecthub-factory.vercel.app").replace(/\/+$/, "");
