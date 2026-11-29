import type { ReactNode } from "react";

import type { Metadata, Viewport } from "next";

import { APP_CONFIG } from "@/config/app-config";

import "./globals.css";

export const metadata: Metadata = {
  title: APP_CONFIG.meta.title,
  description: APP_CONFIG.meta.description,
  applicationName: APP_CONFIG.nameAr,
};

export const viewport: Viewport = {
  themeColor: APP_CONFIG.themeColor,
};

// <html> and <body> are rendered by the locale layout, which knows the language and direction.
export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return children;
}
