"""The local, offline PRADAN-replica demo fixture (Part A-D automation loop demo). Never the
real government site -- these routes only serve fixtures/pradan-mock/*."""
from fastapi.testclient import TestClient

from server.main import app

client = TestClient(app)


def test_home_page_links_to_login():
    r = client.get('/fixture/pradan-mock')
    assert r.status_code == 200
    assert '/fixture/pradan-mock/login' in r.text


def test_login_page_serves():
    r = client.get('/fixture/pradan-mock/login')
    assert r.status_code == 200
    assert 'Sign In' in r.text


def test_catalog_page_serves():
    r = client.get('/fixture/pradan-mock/catalog')
    assert r.status_code == 200
    assert 'Chandrayaan-2' in r.text


def test_download_serves_a_real_named_file():
    r = client.get('/fixture/pradan-mock/download/chandrayaan2_terrain.csv')
    assert r.status_code == 200
    assert 'lat,lon,elevation_m' in r.text


def test_download_rejects_an_unlisted_filename():
    r = client.get('/fixture/pradan-mock/download/../../../etc/passwd')
    assert r.status_code in (404, 422)


def test_download_rejects_a_filename_not_in_the_catalog():
    r = client.get('/fixture/pradan-mock/download/not_a_real_file.csv')
    assert r.status_code == 404
