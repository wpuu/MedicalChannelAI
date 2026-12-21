import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { installSafeTelephoneLinks } from "./utils/safeTelephoneLinks";
import { registerClientErrorReporting } from "./services/errorReporting";

installSafeTelephoneLinks();
registerClientErrorReporting();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
