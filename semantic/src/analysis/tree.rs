//! Walks of a syntax tree that stay fast on a long file and safe on a deeply nested one.

use std::cell::OnceCell;
use std::collections::HashMap;
use tree_sitter::Node;

/// Levels of nested definitions read. Deeper ones are test or generated data, and each level uses the stack of the
/// thread ([`STACK`]), whose overflow would end the whole process.
pub const MAX_DEPTH: usize = 2_000;
/// Stack of the threads that walk syntax trees: several times what `MAX_DEPTH` levels use. Reserved, not occupied.
pub const STACK: usize = 64 * 1024 * 1024;

/// Parent of each node of a tree, read once. `Node::parent` goes down from the root at each call.
pub struct Parents<'t> {
    root: Node<'t>,
    known: OnceCell<HashMap<usize, Node<'t>>>,
}

impl<'t> Parents<'t> {
    pub fn new(root: Node<'t>) -> Self {
        Self { root, known: OnceCell::new() }
    }

    pub fn of(&self, node: Node) -> Option<Node<'t>> {
        self.known.get_or_init(|| self.read()).get(&node.id()).copied()
    }

    fn read(&self) -> HashMap<usize, Node<'t>> {
        let mut known = HashMap::with_capacity(self.root.descendant_count());
        let mut ancestors: Vec<Node> = Vec::new();
        let mut cursor = self.root.walk();
        loop {
            let node = cursor.node();
            if let Some(parent) = ancestors.last() {
                known.insert(node.id(), *parent);
            }
            if cursor.goto_first_child() {
                ancestors.push(node);
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    return known;
                }
                ancestors.pop();
            }
        }
    }
}
