import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Home } from "./pages/Home";
import { Workspace } from "./pages/Workspace";
import { useRoute } from "./router";
import "./styles.css";

function App() {
  const route = useRoute();
  return route.name === "project" ? <Workspace key={route.id} projectId={route.id} /> : <Home />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
