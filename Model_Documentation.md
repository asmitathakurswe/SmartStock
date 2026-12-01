# SmartStock Model Documentation

## Model Name
Ridge Regression

## Dataset
Walmart M5 Forecasting Dataset.

## Objective
To predict future product demand using historical sales data.

## Input Features
- Lag 1: Sales from the previous day.
- Lag 7: Sales from seven days earlier.
- Lag 28: Sales from 28 days earlier.
- Rolling Mean 7: Average sales over the previous seven days.
- Rolling Mean 28: Average sales over the previous 28 days.
- Selling Price
- Weekday
- Month
- Weekend Indicator

## Target Variable
Sales quantity (number of units sold).

## Training Process
1. Historical sales data is loaded.
2. Data is prepared and relevant features are calculated.
3. Ridge Regression learns the relationship between the input features and sales quantity.
4. The trained model is used to predict future demand.

## Why Ridge Regression?
Ridge Regression is a regularised form of linear regression. It helps reduce overfitting by penalising large model coefficients.

## Evaluation Metrics
- MAE: 18.13
- RMSE: 24.00
- R-squared: 0.267

## Implementation
The Ridge Regression forecasting logic is implemented in JavaScript inside App.jsx.

Python was used for preprocessing and exploratory data analysis where applicable.
