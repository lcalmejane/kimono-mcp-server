using System;
using System.IO;
using App.Services;

namespace App
{
    // Settings format: docs/settings.md
    public static class Program
    {
        public static void Main()
        {
            var text = File.ReadAllText("assets/settings.json");
            var missing = File.Exists("assets/missing.json");
            Console.WriteLine(new GreetingService().Greet(text) + missing);
        }
    }
}
