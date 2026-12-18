# 2. Define Smoke Test Cases

**Detail:** Create a JSON file containing the smoke test cases for Round 21. Each test case should include an ID, description, input, expected output, and any dependencies.

**Acceptance:** The JSON file is created and contains at least 5 test cases with valid IDs and descriptions.

**Reviewed:** accepted

## Output

```json
{
  "test_cases": [
    {
      "id": "TC001",
      "description": "Verify user registration with valid credentials",
      "input": {
        "username": "testuser",
        "password": "password123"
      },
      "expected_output": "Registration successful",
      "dependencies": []
    },
    {
      "id": "TC002",
      "description": "Verify user login with valid credentials",
      "input": {
        "username": "testuser",
        "password": "password123"
      },
      "expected_output": "Login successful",
      "dependencies": []
    },
    {
      "id": "TC003",
      "description": "Verify user logout functionality",
      "input": null,
      "expected_output": "Logout successful",
      "dependencies": []
    },
    {
      "id": "TC004",
      "description": "Verify product search functionality",
      "input": {
        "query": "laptop"
      },
      "expected_output": "List of laptops returned",
      "dependencies": []
    },
    {
      "id": "TC005",
      "description": "Verify cart functionality",
      "input": {
        "product_id": "P001",
        "quantity": 1
      },
      "expected_output": "Product added to cart",
      "dependencies": []
    }
  ]
}
```
