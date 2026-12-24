import { DOWNLOAD_URL, installerOs } from "../pwa/defaultApp";
import { readPlatform } from "../pwa/install";
import { isDesktop } from "../desktop/bridge";
import { Icon } from "./icons";

/** Start-screen link to the Mac/Windows installers; hidden inside the desktop app and on devices with no installer. */
export default function DownloadAppLink({ className }: { className?: string }) {
  const os = installerOs(readPlatform());
  if (isDesktop() || !os) return null;
  const label = os === "windows" ? "Download for Windows" : "Download for Mac";
  return (
    <a className={className} href={DOWNLOAD_URL} data-testid="download-app" aria-label={label} title={label}>
      <Icon name="download" size={16} /><span className="install-label">{label}</span>
    </a>
  );
}
