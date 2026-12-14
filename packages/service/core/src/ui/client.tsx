/** The browser half of ./server.tsx's pages: the IIFE assigns these to `EmulatesService`. */
import { mount } from "@crvouga/emulates-ui/react/client"
import { FleetConsole, type FleetConsoleProps } from "./fleet-console.js"

export const mountFleetConsole = (root: HTMLElement, props: FleetConsoleProps) =>
  mount(root, <FleetConsole {...props} />)
