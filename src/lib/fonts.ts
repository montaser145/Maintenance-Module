import { Cairo, Geist_Mono } from "next/font/google";

// Cairo (Arabic + Latin) and Geist Mono, both under the SIL Open Font License.
// No other typeface is bundled with this product.
const cairo = Cairo({
  subsets: ["arabic", "latin"],
  variable: "--font-cairo",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
  display: "swap",
});

export const fontVars = `${cairo.variable} ${geistMono.variable}`;
