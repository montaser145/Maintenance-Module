import packageJson from "../../package.json";

// The product's name, in one place. Sign-in, the browser tab, the installed
// field app and e-mails all read it from here.
export const APP_CONFIG = {
  name: "Juthour Maintenance",
  nameAr: "جذور · الصيانة",
  version: packageJson.version,
  meta: {
    title: "Juthour Maintenance — جذور · الصيانة",
    description: "Maintenance management: fault reports, work orders, dispatch, assets and the technicians' field app.",
  },
  /** Browser / OS chrome tint. */
  themeColor: "#1F4A32",
};
