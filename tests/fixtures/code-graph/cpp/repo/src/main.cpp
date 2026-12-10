#include <vector>
#include "core/engine.hpp"
#include "../include/config.hpp"
#include "absent.hpp"

// Architecture: docs/arch.md
int main() {
    std::vector<int> values{1, 2};
    app::Engine engine;
    return engine.run(values.size()) + app::kDefault;
}
