import { notFound } from "next/navigation";

// Any address under a locale that no page answers: show the translated
// "not found" page (not-found.tsx beside the layout) instead of the bare one.
export default function CatchAll() {
  notFound();
}
