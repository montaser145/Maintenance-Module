"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

// When true, the table renders as stacked label/value cards below `md`.
// Cells without a `label` prop render full-width without a label
// (good for checkboxes, drag handles, action menus).
const ResponsiveTableContext = React.createContext(false)

function Table({
  className,
  responsive = false,
  ...props
}: React.ComponentProps<"table"> & { responsive?: boolean }) {
  return (
    <ResponsiveTableContext.Provider value={responsive}>
      <div
        data-slot={responsive ? "responsive-table" : "table-container"}
        className="relative w-full overflow-x-auto"
      >
        <table
          data-slot="table"
          className={cn("w-full caption-bottom text-sm", className)}
          {...props}
        />
      </div>
    </ResponsiveTableContext.Provider>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "bg-muted/50 border-t font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "hover:bg-muted/50 data-[state=selected]:bg-muted border-b transition-colors",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "text-foreground h-10 px-2 text-start align-middle font-medium whitespace-nowrap [&:has([role=checkbox])]:pe-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

// `label` controls the small-screen label that appears beside the cell value
// when the table is in responsive mode. Pass an empty string (or omit) for
// utility cells (checkboxes, drag handles, kebab menus).
function TableCell({
  className,
  label,
  ...props
}: React.ComponentProps<"td"> & { label?: string; "data-label"?: string }) {
  const isResponsive = React.useContext(ResponsiveTableContext)
  const dataLabel =
    isResponsive && typeof label === "string" ? label : props["data-label"]
  return (
    <td
      data-slot="table-cell"
      data-label={dataLabel}
      className={cn(
        "p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pe-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("text-muted-foreground mt-4 text-sm", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
}
