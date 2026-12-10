require "json"
require_relative "lib/helper.rb"
require_relative "lib/format"
load "tasks/setup.rb"

# Usage: docs/usage.md
TEMPLATE = "views/page.erb"

class App
  def call
    Helper.greet(TEMPLATE)
  end
end
