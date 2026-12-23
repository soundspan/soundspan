import { DeviceLibraryView } from "@/features/device-library/components/DeviceLibraryView";

/** The only page that also opens without a connection to the server. */
export default function OnThisDevicePage() {
    return <DeviceLibraryView />;
}
