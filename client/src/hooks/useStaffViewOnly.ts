import { useAuth } from "@/_core/hooks/useAuth";

export function useStaffViewOnly() {
  const { user } = useAuth();
  return user?.viewOnly === true;
}
