import React from "react";
import { createRoot } from "react-dom/client";
import CloudFnConsole from "../../app/console";
import "../../app/globals.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <CloudFnConsole userName="自托管管理员" />
  </React.StrictMode>,
);
