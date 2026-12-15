import { createRoot } from "react-dom/client"
import { HashRouter, useLocation, useNavigate, useParams } from "react-router"
import { Provider } from "react-redux"
import { useEffect } from "react"
import { store } from "./store.ts"
import history from "./history.ts"
import { AppRoutes } from "./routes.tsx"
import "./css/index.css"

// eslint-disable-next-line react-refresh/only-export-components
const AppWithHistory = () => {
  const location = useLocation()
  const navigate = useNavigate()
  const params = useParams()

  useEffect(() => {
    history.location = location
    history.navigate = navigate
    history.params = params
  }, [location, navigate, params])

  return <AppRoutes />
}

createRoot(document.getElementById("root")!).render(
  // <StrictMode>
  <Provider store={store}>
    <HashRouter>
      <AppWithHistory />
    </HashRouter>
  </Provider>,
  // </StrictMode>,
)
