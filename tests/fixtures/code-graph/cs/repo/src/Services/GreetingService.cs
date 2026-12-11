namespace App.Services
{
    public interface IGreeter
    {
        string Greet(string name);
    }

    public class GreetingService : IGreeter
    {
        public string Greet(string name) => "Hello " + name;
    }
}
