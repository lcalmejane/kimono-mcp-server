mod util;
mod net;
mod missing;
mod inline {
    pub fn local() -> u8 { 1 }
}

// Protocol notes: docs/notes.md
const DATA: &str = include_str!("../assets/data.txt");

fn main() {
    let total = util::helper(DATA.len()) + net::connect() + inline::local() as usize;
    println!("{}", total);
}
