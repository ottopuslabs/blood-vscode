/** What `package.blood` and `workspace.blood` accept, written as Blood so the same completion and hover code serves both. */
export const MANIFEST_SCHEMA = `
/// A Blood package.
pub struct Package {
    /// The name other packages and commands use.
    pub name: str
    /// A SemVer version.
    pub version: str
    /// Where the sources are, relative to this file.
    pub src: str
    /// The function \`blood run\` and \`blood build\` start from, such as \`app.main\`.
    pub entry: str
    /// What the package may reach: files, network and so on. An empty list means nothing.
    pub caps: Vec<Cap>
    /// What only its tests may reach.
    pub test_caps: Vec<Cap>
    pub deps: Vec<Dep>
    /// Packages only the tests use.
    pub test_deps: Vec<Dep>
    /// Native code to compile or link.
    pub ffi: Ffi
    /// Capabilities you approve for indirect dependencies.
    pub grants: Vec<Grant>
    /// Paths Blood should not load.
    pub unloaded: Vec<str>
    /// The compiler version to use, without a leading \`v\`.
    pub toolchain: str
}
/// Several packages in one checkout.
pub struct Workspace {
    /// Folders or patterns, such as \`apps/*\`.
    pub members: Vec<str>
    /// The members a bare command uses.
    pub default: Vec<str>
    pub grants: Vec<Grant>
    pub toolchain: str
}
/// A dependency.
pub struct Dep {
    pub name: str
    pub source: Source
    pub caps: Vec<Cap>
    /// Let this dependency use native code.
    pub allow_ffi: bool
}
/// Where a dependency comes from.
pub enum Source {
    /// Blood's own package collection.
    Blood
    /// Another member of this workspace.
    Workspace
    Path { path: str }
    Git { url: str, tag: str }
}
/// A capability approved for an indirect dependency.
pub struct Grant {
    pub via: Vec<str>
    pub caps: Vec<Cap>
    pub allow_ffi: bool
}
pub struct Ffi {
    /// The exported symbols, such as \`app_*\`.
    pub symbols: Vec<str>
}
`;
