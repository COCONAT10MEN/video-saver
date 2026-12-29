fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../../../assets/logo.ico");
        res.set("ProductName", "Video Saver Setup");
        res.set("FileDescription", "Video Saver Setup Wizard");
        res.set("CompanyName", "COCONAT10MEN");
        res.set("LegalCopyright", "COCONAT10MEN");
        res.set("ProductVersion", "1.0.0");
        res.set("FileVersion", "1.0.0");
        res.set_manifest(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" processorArchitecture="*" name="COCONAT10MEN.VideoSaver.Setup" type="win32"/>
  <description>Video Saver Setup</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>"#,
        );
        res.compile().expect("Failed compiling Windows resources for setup launcher");
    }
}
