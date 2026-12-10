pub fn helper(value: usize) -> usize {
    value + 1
}

pub struct Counter {
    pub count: usize,
}

impl Counter {
    pub fn increment(&mut self) {
        self.count += 1;
    }
}
