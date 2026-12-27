fn main() {
    println!("cargo:rerun-if-changed=Cargo.toml");
    let revision = include_str!("Cargo.toml")
        .lines()
        .find(|line| line.starts_with("sqlrender-core ="))
        .and_then(|line| line.split_once("rev = \""))
        .and_then(|(_, rest)| rest.split('"').next())
        .expect("pin sqlrender-core to a git revision");
    println!("cargo:rustc-env=SQLRENDER_REV={revision}");
}
