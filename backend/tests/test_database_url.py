from unittest.mock import patch

import pytest
from pydantic import ValidationError
from sqlalchemy.dialects.mssql.pyodbc import MSDialect_pyodbc

from app.core.config import Settings
from app.core.database import database_url


def test_local_login_still_uses_windows_integrated_authentication():
    with patch('app.core.database.get_settings', return_value=Settings(_env_file=None)):
        url = database_url()
    assert 'Trusted_Connection=yes' in url.query['odbc_connect']


def test_hosted_login_passes_odbc_credentials_without_exposing_password_in_url():
    password = 'example;password}with delimiters'
    settings = Settings(
        _env_file=None, sql_server='tcp:database.example.com,1433', sql_user='earthtrend_reader',
        sql_password=password,
    )
    with patch('app.core.database.get_settings', return_value=settings):
        url = database_url()

    args, _ = MSDialect_pyodbc().create_connect_args(url)
    assert 'Server=tcp:database.example.com,1433' in args[0]
    assert 'UID=earthtrend_reader' in args[0]
    assert 'PWD={example;password}}with delimiters}' in args[0]
    assert 'Encrypt=yes' in args[0]
    assert 'TrustServerCertificate=no' in args[0]
    assert password not in str(url)


@pytest.mark.parametrize('login', [{'sql_user': 'reader'}, {'sql_password': 'example'}])
def test_partial_hosted_login_is_rejected(login):
    with pytest.raises(ValidationError, match='SQL_USER and SQL_PASSWORD must both be set'):
        Settings(_env_file=None, **login)
