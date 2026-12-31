import { Navigate, Outlet } from "react-router"
import { ActionRejectedBanner } from "./ui/action-rejected-banner"
import useIsConnected from "@/hooks/useIsConnected.ts"

const RequireConnection = () => {
  const isConnected = useIsConnected()

  return isConnected
    ? (
      <>
        <ActionRejectedBanner />
        <Outlet/>
      </>
    )
    : <Navigate replace to="/connect"/>
}

export default RequireConnection
